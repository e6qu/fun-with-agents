// The main agent's conversation as pi's messages (pi's `docs/message-types.md`):
// what `fwa export --pi-session` writes and what the pi dialect of `fwa rpc`
// answers `get_messages` with. A function of the log alone.
//
// What pi has no place for is left out, and DESIGN 29.5 lists it: a vendor's
// opaque reasoning, the images of a message (the log keeps them by hash), the
// calls a program made from inside `run_code`, and everything that is not the
// conversation (hooks, egress records, decisions). The assistant's text and
// tool calls, the tool results and the user's messages are all there.

import { modelApi, modelToolResult } from '@fwa/core';
import type { AgentEvent, AssistantMessage, ModelRef, ModelUsage, Payload, StopCause } from '@fwa/core';
import { argumentsJson, payloadText } from '../payload-json.ts';
import type { Json } from '../payload-json.ts';

export type { Json } from '../payload-json.ts';

/** One entry of the conversation: a message, or a change of model (pi's `model_change`). */
export type PiEntry =
  | { readonly kind: 'Message'; readonly seq: number; readonly at: number; readonly message: Json }
  | { readonly kind: 'ModelChange'; readonly seq: number; readonly at: number; readonly provider: string; readonly modelId: string };

/** pi's name for the API each provider's adapter calls. */
export function piApi(model: ModelRef): string {
  const api = modelApi(model.provider);
  return api === 'Messages' ? 'anthropic-messages' : api === 'Responses' ? 'openai-responses' : 'openai-completions';
}

/** Dollars, as pi counts cost, from millionths of a dollar per million tokens. */
function dollars(tokens: number, microPerMillion: number): number {
  return (tokens * microPerMillion) / 1_000_000 / 1_000_000;
}

/** Token counts as `piUsage` reads them: a reply's `ModelUsage`, or the zeros of one that has not been answered. */
export type PiTokens = { readonly [Kind in keyof ModelUsage]: number };

/** pi's `Usage`: tokens, and their cost in dollars at the model's configured prices. */
export function piUsage(usage: PiTokens, model: ModelRef): Json {
  const cost = {
    input: dollars(usage.input, model.pricing.inputPerMillion),
    output: dollars(usage.output, model.pricing.outputPerMillion),
    cacheRead: dollars(usage.cacheRead, model.pricing.cacheReadPerMillion),
    cacheWrite: dollars(usage.cacheWrite, model.pricing.cacheWritePerMillion),
  };
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
    cost: { ...cost, total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite },
  };
}

function stopReason(stop: StopCause): string {
  switch (stop.kind) {
    case 'EndTurn':
      return 'stop';
    case 'ToolUse':
      return 'toolUse';
    case 'MaxOutputTokens':
      return 'length';
    case 'Refusal':
      return 'error';
  }
}

/**
 * The main agent's log as pi's conversation, in order. `events` is the whole
 * log: a message is only known with the model call it answers.
 */
export function piEntries(events: readonly AgentEvent[]): readonly PiEntry[] {
  /** The model each call of the conversation went to, by effect; a summary the core asked for is not one of them. */
  const called = new Map<string, ModelRef>();
  const summaries = new Set<string>();
  /** The tool each model call of a tool was for, by call id: a result names it. */
  const tools = new Map<string, string>();
  const entries: PiEntry[] = [];
  for (const event of events) {
    switch (event.kind) {
      case 'user_message':
        entries.push({ kind: 'Message', seq: event.seq, at: event.at, message: piUser(event.text, event.at) });
        break;
      case 'model_call':
        if (event.purpose === 'Turn') called.set(event.effect, event.model);
        else summaries.add(event.effect);
        break;
      case 'epoch_start':
        if (event.reason === 'ModelChanged') entries.push({ kind: 'ModelChange', seq: event.seq, at: event.at, provider: event.model.provider, modelId: event.model.model });
        break;
      case 'assistant_message': {
        // A summary the core asked for (compaction, a switch of model) is not part of the conversation the user had.
        if (summaries.has(event.effect)) break;
        const model = called.get(event.effect);
        if (model === undefined) throw new Error(`event ${event.seq} answers model call ${event.effect}, which is not in the log`);
        for (const part of event.message.parts) if (part.kind === 'ToolUse') tools.set(part.call, part.name);
        entries.push({ kind: 'Message', seq: event.seq, at: event.at, message: piAssistant(event.message, model, event.at) });
        break;
      }
      case 'policy_denied':
      case 'tool_outcome_unknown':
      case 'tool_result': {
        // Only the model's own calls: a program's calls inside `run_code` are its business, and the core's are not the conversation.
        const result = modelToolResult(event);
        if (result === undefined) break;
        const name = tools.get(result.call);
        if (name === undefined) throw new Error(`event ${event.seq} is the result of call ${result.call}, which no assistant message made`);
        entries.push({ kind: 'Message', seq: event.seq, at: event.at, message: piToolResult(result.call, name, result.content, result.status === 'Error', event.at) });
        break;
      }
      default:
        break;
    }
  }
  return entries;
}

/** One assistant message as pi has it, for the model its call went to. */
export function piAssistant(message: AssistantMessage, model: ModelRef, at: number): Json {
  const content: Json[] = [];
  for (const part of message.parts) {
    if (part.kind === 'Text') content.push({ type: 'text', text: part.text });
    else if (part.kind === 'ToolUse') content.push({ type: 'toolCall', id: part.call, name: part.name, arguments: argumentsJson(part.args) });
  }
  const refusal = message.stop.kind === 'Refusal' ? { errorMessage: message.stop.detail } : {};
  return {
    role: 'assistant',
    content,
    api: piApi(model),
    provider: model.provider,
    model: model.model,
    usage: piUsage(message.usage, model),
    stopReason: stopReason(message.stop),
    ...refusal,
    timestamp: at,
  };
}

export function piToolResult(call: string, tool: string, content: Payload, failed: boolean, at: number): Json {
  return { role: 'toolResult', toolCallId: call, toolName: tool, content: [{ type: 'text', text: payloadText(content) }], isError: failed, timestamp: at };
}

export function piUser(text: string, at: number): Json {
  return { role: 'user', content: text, timestamp: at };
}

export function piArguments(args: Payload): Json {
  return argumentsJson(args);
}

/** The messages alone, as `get_messages` answers. */
export function piMessages(events: readonly AgentEvent[]): readonly Json[] {
  return piEntries(events).flatMap((entry) => (entry.kind === 'Message' ? [entry.message] : []));
}
