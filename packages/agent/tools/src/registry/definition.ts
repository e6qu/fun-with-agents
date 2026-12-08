// What a built-in tool is: a descriptor for the core, a codec for its input,
// and either a mapping to an invocation the core understands or a function
// the imperative shell runs. Tool arguments are parsed here, at the boundary,
// into the tool's input type and nowhere else (19.2).

import { ToolName, ToolSource, unknownShape } from '@fwa/core';
import type {
  ActorId,
  AgentParameters,
  CallRef,
  EffectId,
  EgressRecord,
  EventSeq,
  LayerId,
  MemorySetting,
  Millis,
  Payload,
  Result,
  RoleName,
  ToolDescriptor,
  ToolInvocation,
  ToolRunOutcome,
  WorkspacePath,
} from '@fwa/core';
import { parseJsonBytes } from '@fwa/codec';
import type { EgressProxy } from '@fwa/egress';
import type { Codec, ParseError } from '@fwa/codec';

export interface ParseContext {
  /** Relative paths in tool arguments resolve against this. */
  readonly workingDirectory: WorkspacePath;
  /** Where the memory tools keep their notes, if anywhere (C6). */
  readonly memory: MemorySetting;
}

/** Who is calling an agent-side tool, and from where. */
export interface CallContext {
  readonly agent: ActorId;
  readonly role: RoleName;
  readonly caller: CallRef;
  readonly layer: LayerId;
  readonly at: Millis;
  /** The sequence number of the event that recorded this call. */
  readonly seq: EventSeq;
  /** The effect the call runs under: who any request it makes is recorded for (E8). */
  readonly effect: EffectId;
  /** The calling agent's parameters, its policy among them, already narrowed for its task. */
  readonly parameters: AgentParameters;
  /** Ends when the call's deadline passes or its agent stops (K4). */
  readonly signal: AbortSignal;
  /** Takes the record of every request the call made through the egress proxy, to be logged with its result (E8). */
  readonly recordEgress: (record: EgressRecord) => void;
  /** The egress proxy's fetch for this call (E1): what it sends is recorded as `recordEgress` records. */
  readonly fetch: typeof globalThis.fetch;
  /**
   * The egress proxy's buffered form for this call (E1). Like `fetch`, it asks
   * the deployment's egress hooks about each request first (26.3); the caller
   * passes what it sends to `recordEgress`. `handOut` gives a minted
   * credential's token to an agent of a role the configuration hands it out
   * to (24.3); no hook is asked, as no request of the agent's is made.
   */
  readonly egress: Pick<EgressProxy, 'request' | 'handOut'>;
}

/** A tool the core interprets: its parsed input becomes a typed invocation. */
export interface CoreTool {
  readonly kind: 'Core';
  readonly descriptor: ToolDescriptor;
  readonly parse: (args: Payload, context: ParseContext) => ToolInvocation;
}

/** A tool the imperative shell runs on the agent side. `H` is what it needs from its host. */
export interface AgentTool<H> {
  readonly kind: 'Agent';
  readonly descriptor: ToolDescriptor;
  readonly parse: (args: Payload, context: ParseContext) => ToolInvocation;
  readonly run: (args: Payload, host: H, call: CallContext) => Promise<ToolRunOutcome>;
}

export type BuiltinTool<H> = CoreTool | AgentTool<H>;

export const BUILTIN_SOURCE: ToolSource = source('builtin');

function source(text: string): ToolSource {
  if (ToolSource.is(text)) return text;
  throw new Error(`not a tool source: ${text}`);
}

export function toolName(text: string): ToolName {
  if (ToolName.is(text)) return text;
  throw new Error(`not a tool name: ${text}`);
}

export interface DescriptorOptions {
  readonly name: string;
  readonly description: string;
  readonly access: ToolDescriptor['access'];
  readonly loading: ToolDescriptor['loading'];
  readonly polling: ToolDescriptor['polling'];
  /** T5: a tool with no declared output schema says so, with `unknownShape`. */
  readonly output: ToolDescriptor['output'];
}

/** The usual descriptor settings: loaded up front, not polling, output undeclared. */
export function describe(name: string, access: ToolDescriptor['access'], description: string): DescriptorOptions {
  return { name, description, access, loading: 'Upfront', polling: { kind: 'NotPolling' }, output: unknownShape };
}

function descriptorOf<I>(options: DescriptorOptions, input: Codec<I>): ToolDescriptor {
  return {
    name: toolName(options.name),
    source: BUILTIN_SOURCE,
    description: options.description,
    input: input.shape,
    output: options.output,
    access: options.access,
    polling: options.polling,
    loading: options.loading,
  };
}

export function describeProblem(error: ParseError): string {
  return `${error.path}: expected ${error.expected}, found ${error.found}`;
}

export function coreTool<I>(
  options: DescriptorOptions,
  input: Codec<I>,
  toInvocation: (input: I, context: ParseContext, tool: ToolName) => Result<ToolInvocation, string>,
): CoreTool {
  const descriptor = descriptorOf(options, input);
  return {
    kind: 'Core',
    descriptor,
    parse: (args, context) => {
      const parsed = parseJsonBytes(input, args.bytes);
      if (!parsed.ok) return { kind: 'Invalid', tool: descriptor.name, args, problem: describeProblem(parsed.error) };
      const invocation = toInvocation(parsed.value, context, descriptor.name);
      return invocation.ok ? invocation.value : { kind: 'Invalid', tool: descriptor.name, args, problem: invocation.error };
    },
  };
}

export function agentTool<I, H>(
  options: DescriptorOptions,
  input: Codec<I>,
  run: (input: I, host: H, call: CallContext) => Promise<ToolRunOutcome>,
): AgentTool<H> {
  const descriptor = descriptorOf(options, input);
  return {
    kind: 'Agent',
    descriptor,
    parse: (args) => {
      const parsed = parseJsonBytes(input, args.bytes);
      if (!parsed.ok) return { kind: 'Invalid', tool: descriptor.name, args, problem: describeProblem(parsed.error) };
      return { kind: 'Opaque', tool: descriptor.name, args };
    },
    run: async (args, host, call) => {
      const parsed = parseJsonBytes(input, args.bytes);
      if (!parsed.ok) return { kind: 'Failed', message: `invalid arguments: ${describeProblem(parsed.error)}` };
      return run(parsed.value, host, call);
    },
  };
}
