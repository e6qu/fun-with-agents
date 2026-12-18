// Builders for core tests. No host, no mocks: values in, values out (design 13).

import {
  ANY_FILTER,
  CONFIGURED_DECISIONS,
  ActorId,
  CallId,
  Count,
  EffectId,
  HookName,
  LayerId,
  MicroUsd,
  Millis,
  ModelName,
  RoleName,
  SessionId,
  TokenCount,
  ToolName,
  ToolSource,
  WorkspacePath,
  makeAgent,
  textPayload,
  unknownShape,
} from '../src/index.ts';
import type {
  Actor,
  AgentEvent,
  AgentMessage,
  AgentParameters,
  AgentState,
  AssistantPart,
  BrandError,
  Decision,
  Effect,
  FsReply,
  HookDefinition,
  HookPoint,
  Result,
  RoleDefinition,
  StopCause,
  ToolDescriptor,
  ToolInvocation,
} from '../src/index.ts';

export function must<T>(result: Result<T, BrandError>): T {
  if (result.ok) return result.value;
  throw new Error(`test value did not parse: ${result.error.brand} ${result.error.found}`);
}

export const actorId = (text: string): ActorId => must(ActorId.parse(text));
export const tool = (text: string): ToolName => must(ToolName.parse(text));
export const path = (text: string): WorkspacePath => must(WorkspacePath.parse(text));
export const count = (value: number): Count => must(Count.parse(value));
export const millis = (value: number): Millis => must(Millis.parse(value));
export const tokens = (value: number): TokenCount => must(TokenCount.parse(value));
export const usd = (value: number): MicroUsd => must(MicroUsd.parse(value));
export const callId = (text: string): CallId => must(CallId.parse(text));
export const effect = (text: string): EffectId => must(EffectId.parse(text));
export const layer = (text: string): LayerId => must(LayerId.parse(text));
export const hook = (text: string): HookName => must(HookName.parse(text));
export const roleName = (text: string): RoleName => must(RoleName.parse(text));
const source = must(ToolSource.parse('builtin'));

export function descriptor(name: string, access: 'ReadOnly' | 'Mutating' = 'Mutating'): ToolDescriptor {
  return {
    name: tool(name),
    source,
    description: name,
    input: unknownShape,
    output: unknownShape,
    access,
    polling: { kind: 'NotPolling' },
    loading: 'Upfront',
  };
}

export const TOOLS: readonly ToolDescriptor[] = [
  descriptor('read_file', 'ReadOnly'),
  descriptor('write_file'),
  descriptor('edit_file'),
  descriptor('run_code'),
  descriptor('todo'),
  descriptor('blocked', 'ReadOnly'),
  descriptor('lookup', 'ReadOnly'),
  descriptor('forbidden'),
];

export function leadRole(overrides: Partial<RoleDefinition> = {}): RoleDefinition {
  return {
    name: roleName('lead'),
    tier: 'lead',
    instructions: 'Be useful.',
    tools: ['read_file', 'write_file', 'edit_file', 'run_code', 'todo', 'blocked', 'lookup'].map(tool),
    paths: [
      { prefix: path('/workspace'), access: 'ReadWrite' },
      { prefix: path('/self'), access: 'ReadWrite' },
      { prefix: path('/etc'), access: 'Read' },
    ],
    model: {
      provider: 'anthropic',
      model: must(ModelName.parse('test-model')),
      maxOutputTokens: count(1000),
      effort: 'high',
      pricing: {
        inputPerMillion: usd(1_000_000),
        outputPerMillion: usd(2_000_000),
        cacheReadPerMillion: usd(0),
        cacheWritePerMillion: usd(0),
      },
    },
    ...overrides,
  };
}

export function parameters(overrides: Partial<AgentParameters> = {}): AgentParameters {
  const role = overrides.role ?? leadRole();
  return {
    identity: { name: 'fun-with-agents', version: '0.1.0', commit: 'abc1234', host: 'test' },
    judge: leadRole({ name: must(RoleName.parse('reviewer')), tools: [] }),
    session: must(SessionId.parse('s1')),
    self: actorId('main'),
    directory: actorId('directory'),
    task: { kind: 'Root' },
    role,
    catalogue: [role],
    tools: TOOLS,
    sources: [{ source, style: 'Direct' }],
    hooks: [],
    decisionSettings: CONFIGURED_DECISIONS,
    decisions: { kind: 'Off' },
    bounds: {
      modelTurnsPerUserTurn: count(50),
      modelTurnsPerSession: count(500),
      toolCallsPerModelTurn: count(20),
      wallMsPerUserTurn: count(600_000),
      wallMsPerSession: count(6_000_000),
      tokensPerSession: tokens(10_000_000),
      spendPerSession: usd(1_000_000_000),
      spawnsPerAgent: count(8),
      spawnDepth: count(3),
      stopDenialsPerUserTurn: count(2),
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
    deadlines: {
      callModel: count(120_000),
      runTool: count(60_000),
      runHook: count(1_000),
      egress: count(30_000),
      workspaceOp: count(10_000),
      exec: count(60_000),
      delivery: count(5_000),
    },
    compaction: { mode: 'SummariseWithRecall', thresholdTokens: tokens(100_000), keepRecentRounds: count(1) },
    checkpointInterval: count(1_000),
    offloadBytes: count(10_000),
    offloadPreviewBytes: count(100),
    processLimits: { wallMs: count(10_000), memoryBytes: count(64_000_000), outputBytes: count(100_000), hostCalls: count(5) },
    layer: layer('L1'),
    workingDirectory: path('/workspace'),
    projectInstructions: [],
    memory: { kind: 'NoMemory' },
    turnSnapshots: { kind: 'Off' },
    retention: { keepRecent: 8, olderEveryMs: 3_600_000, maxBytes: 1_073_741_824 },
    protection: { projectRoot: path('/workspace'), projectPaths: [], lineage: [role.name], selfCheckout: { kind: 'None' } },
    ...overrides,
  };
}

export function hookAt(name: string, ...points: HookPoint[]): HookDefinition {
  const [first, ...rest] = points;
  if (first === undefined) throw new Error('a hook needs a point');
  return {
    name: hook(name),
    kind: 'Program',
    points: [first, ...rest],
    filter: ANY_FILTER,
  };
}

/** Drives an actor the way a shell would: step, then fold the returned events. */
export class Driver {
  readonly actor: Actor<AgentState, AgentMessage, AgentEvent, Effect>;
  state: AgentState;
  readonly log: AgentEvent[] = [];
  readonly effects: Effect[] = [];
  now = 1_000;
  readonly params: AgentParameters;

  constructor(params: AgentParameters) {
    this.params = params;
    this.actor = makeAgent(params, millis(0));
    this.state = this.actor.initial;
  }

  at(): Millis {
    this.now += 10;
    return millis(this.now);
  }

  send(message: AgentMessage): Decision<AgentEvent, Effect> {
    const decision = this.actor.step(this.state, message);
    for (const event of decision.events) {
      this.state = this.actor.apply(this.state, event);
      this.log.push(event);
    }
    this.effects.push(...decision.effects);
    return decision;
  }

  user(text: string, priority: 'Interrupt' | 'Next' | 'Later' = 'Next'): Decision<AgentEvent, Effect> {
    return this.send({ kind: 'UserMessage', at: this.at(), text, images: [], priority });
  }

  /** The most recent effect of a kind that has not been answered through this driver. */
  last(kind: Effect['body']['kind']): Effect {
    for (let i = this.effects.length - 1; i >= 0; i--) {
      const candidate = this.effects[i];
      if (candidate !== undefined && candidate.body.kind === kind) return candidate;
    }
    throw new Error(`no ${kind} effect was issued`);
  }

  reply(parts: readonly AssistantPart[], inputTokens = 100, stop?: StopCause): Decision<AgentEvent, Effect> {
    const call = this.last('CallModel');
    const hasTools = parts.some((part) => part.kind === 'ToolUse');
    return this.send({
      kind: 'ModelResult',
      at: this.at(),
      effect: call.id,
      result: {
        kind: 'Completed',
        message: {
          parts,
          stop: stop ?? (hasTools ? { kind: 'ToolUse' } : { kind: 'EndTurn' }),
          usage: { input: tokens(inputTokens), output: tokens(10), cacheRead: tokens(0), cacheWrite: tokens(0) },
        },
      },
      egress: [],
    });
  }

  /** Answers the judge that was asked last with this reply. */
  judge(reply: string, inputTokens = 40, stop: StopCause = { kind: 'EndTurn' }): Decision<AgentEvent, Effect> {
    return this.send({
      kind: 'JudgeResult',
      decision: { kind: 'NoDecision' },
      at: this.at(),
      effect: this.last('Judge').id,
      result: {
        kind: 'Completed',
        message: {
          parts: [{ kind: 'Text', text: reply }],
          stop,
          usage: { input: tokens(inputTokens), output: tokens(10), cacheRead: tokens(0), cacheWrite: tokens(0) },
        },
      },
      egress: [],
    });
  }

  fs(effectId: EffectId, reply: FsReply, text = 'ok'): Decision<AgentEvent, Effect> {
    return this.send({
      kind: 'WorkspaceResult',
      at: this.at(),
      effect: effectId,
      body: { kind: 'Fs', reply, content: textPayload(text), images: [] },
    });
  }

  kinds(): string[] {
    return this.log.map((event) => event.kind);
  }
}

export const text = (value: string): AssistantPart => ({ kind: 'Text', text: value });

export function use(id: string, invocation: ToolInvocation): AssistantPart {
  return { kind: 'ToolUse', call: callId(id), name: invocation.tool, args: textPayload('{}'), invocation };
}

export function read(file: string): ToolInvocation {
  return { kind: 'File', tool: tool('read_file'), op: { kind: 'Read', path: path(file), range: { kind: 'Whole' } } };
}

export function write(file: string, content: string): ToolInvocation {
  return {
    kind: 'File',
    tool: tool('write_file'),
    op: { kind: 'Write', path: path(file), content: textPayload(content), mode: 'CreateOrOverwrite' },
  };
}

export function blocked(reason: string): ToolInvocation {
  return { kind: 'Blocked', tool: tool('blocked'), reason };
}

export function lookup(query: string): ToolInvocation {
  return { kind: 'Opaque', tool: tool('lookup'), args: textPayload(query) };
}

export const statted = (file: string): FsReply => ({
  kind: 'Statted',
  info: { path: path(file), kind: 'File', size: 1, mode: 0o644, mtime: millis(1), content: { kind: 'NoContent' } },
});
