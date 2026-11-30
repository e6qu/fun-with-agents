// A session: its actors and the performing of their effects through the ports
// (8.3 step 5). Everything here is mechanical. No tool is chosen, no result
// interpreted, and nothing is retried by a different route.

import { ActorId, absurd, assembleRequest, childParameters, directoryActor, haltEvents, invocationHash, makeAgent, none, some, textPayload, usageCost } from '@fwa/core';
import type {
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
  LayerId,
  Millis,
  ModelFailure,
  Option,
  Priority,
  Result,
  SessionId,
} from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import type { EgressProxy } from '@fwa/egress';
import { bugRecordCodec, coreFaultRecord } from '@fwa/self';
import { renderFsReplyForCode, renderFsReplyForModel, renderProcessForModel, renderResponseForCode, renderResponseForModel } from '@fwa/tools';
import type { CallContext, FactsHost, FactsPort, ToolHost, ToolRegistry } from '@fwa/tools';
import { actorSpec } from './actor-spec.ts';
import { agentParameters, publicConfigJson } from './config.ts';
import type { Config } from './config.ts';
import type { ActorRecord, Hooks, ModelProvider, Store, Telemetry, TelemetryValue, Timers, Workspace } from './ports.ts';
import { ActorRunner } from './runner.ts';
import type { ActorBinding } from './runner.ts';

export type SessionNotice =
  | { readonly kind: 'Event'; readonly actor: ActorId; readonly event: AgentEvent }
  | { readonly kind: 'DirectoryEvent'; readonly event: DirectoryEvent }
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
  readonly tools: ToolRegistry<ToolHost & FactsHost>;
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
  private readonly directory: ActorRunner<DirectoryState, DirectoryMessage, DirectoryEvent>;
  private readonly spans: Span[] = [];
  private readonly aborts = new Map<string, AbortController>();
  private readonly toolHost: ToolHost & FactsHost;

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
    const created: ActorRunner<AgentState, AgentMessage, AgentEvent>[] = [];
    for (const record of store.listActors()) {
      if (record.kind === 'Agent') created.push(this.adopt(record));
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
      const narrowed = childParameters(this.agent(spec.value.parent).parameters, record.id, spec.value.brief, spec.value.layer, spec.value.depth);
      if (!narrowed.ok) throw new Error(`actor "${record.id}": role "${narrowed.error.role}" is not in the role catalogue`);
      parameters = narrowed.value;
    }
    const runner = new ActorRunner(this.agentBinding(parameters), {
      store,
      timers: this.deps.timers,
      perform: (actor, effect) => this.perform(actor, effect),
      committed: (actor, events) => {
        for (const event of events) this.deps.notify({ kind: 'Event', actor, event });
      },
      faulted: (actor, detail, _from, message) => this.recordFault(actor, detail, message),
      crashLoopLimit: config.crashLoopLimit,
    });
    this.agents.set(record.id, { runner, parameters });
    return runner;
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
    // A faulted child cannot report for itself. Its parent is told on its behalf, so nothing waits on it forever.
    const faulted = this.agents.get(actor);
    if (faulted !== undefined && faulted.parameters.task.kind === 'Delegated') {
      const state = faulted.runner.state;
      this.agent(faulted.parameters.task.parent).runner.deliver({
        kind: 'Mail',
        at: timers.now(),
        from: actor,
        body: {
          kind: 'TaskResult',
          result: { child: actor, outcome: { kind: 'Failed', reason: `the agent faulted: ${detail}` }, layer: state.layer, base: faulted.parameters.layer, tokens: state.counters.tokens, spend: state.counters.spend },
        },
      });
    }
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
        const call: CallContext = { agent: actor, role: parameters.role.name, caller: body.caller, layer: body.layer, at: timers.now(), seq: seqOfEffect(effect.id) };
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
            workspace.hostReturn(op.execution, op.index, op.result);
            return;
          case 'Kill':
            workspace.kill(op.execution);
            return;
        }
        return;
      }

      case 'SendMail': {
        const recipient = this.agent(body.to).runner;
        if (body.body.kind === 'Cancel') recipient.deliver({ kind: 'CancelRequested', at: timers.now(), by: actor });
        else recipient.deliver({ kind: 'Mail', at: timers.now(), from: actor, body: body.body });
        return;
      }

      case 'RecordLink':
        this.directory.deliver({ kind: 'Record', at: timers.now(), record: body.record });
        return;

      case 'SetTimer': {
        const delay = Math.max(0, body.at - timers.now());
        timers.after(delay, () => runner.answer(effect.id, { kind: 'TimerFired', at: timers.now(), effect: effect.id }, true));
        return;
      }

      case 'SpawnAgent': {
        // Delivery is at least once: a child that already exists is not created again.
        if (this.agents.has(body.child)) return;
        const record: ActorRecord = {
          id: body.child,
          kind: 'Agent',
          spec: actorSpec.encode({ kind: 'Child', parent: actor, brief: body.brief, layer: body.layer, depth: body.depth }),
          createdAt: timers.now(),
        };
        this.deps.store.putActor(record);
        // Starting is recovering (K2): the child's first message is `Resumed`, and it begins from its brief.
        this.adopt(record).start();
        return;
      }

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
    let retried = 0;
    for (;;) {
      const started = timers.now();
      const result = await provider.call(request, {
        idempotencyKey: effect,
        signal: this.signalFor(effect),
        fetch: proxied,
        parseToolCall: (name, args) => tools.parse(name, args, parseContext),
        onDelta: (text) => this.deps.notify({ kind: 'Delta', actor, text }),
      });
      this.aborts.delete(effect);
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
        return result;
      }
      attributes.push(['error.type', result.error.kind]);
      this.span('chat', started, attributes);
      // Principle 2: the identical request may be repeated a bounded number of
      // times under the same idempotency key. Nothing else is tried.
      if (!retryable(result.error) || retried >= config.modelRetries) {
        return result.error.kind === 'ProviderError' ? { ok: false, error: { ...result.error, retried } } : result;
      }
      retried++;
      await new Promise<void>((resolve) => timers.after(500 * 2 ** (retried - 1), resolve));
    }
  }

  // --- what agent-side tools may ask of the session -----------------------------------------

  private makeToolHost(): ToolHost & FactsHost {
    const { store, config } = this.deps;
    return {
      facts: this.deps.facts,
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
