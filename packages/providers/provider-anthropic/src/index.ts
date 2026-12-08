// The Claude adapter (D13, A6, A7): performs model-call effects with the
// official SDK and nothing else. It translates between the core's one message
// format and the Messages API, and is the boundary where the vendor's response
// is parsed into an `AssistantMessage` (19.2).
//
// The SDK is given the egress proxy's `fetch` and a placeholder key (E10): the
// real key is attached by the proxy, by destination, and is never here.

import Anthropic from '@anthropic-ai/sdk';
import { CallId, TokenCount, err, jsonPayload, ok, toBase64, utf8Decode } from '@fwa/core';
import type { AssistantMessage, AssistantPart, ContextItem, ImageRef, InjectedData, ModelFailure, ModelRequest, Payload, Result, StopCause } from '@fwa/core';
import { toJsonSchema } from '@fwa/codec';
import { providerFailureOf } from '@fwa/core';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';

/** What the SDK is told its key is. The egress proxy replaces it on the way out. */
export const PLACEHOLDER_KEY = 'placeholder-replaced-by-the-egress-proxy';

/** The one host this adapter talks to. The egress rules and the secret binding name the same host. */
export const API_HOST = 'api.anthropic.com';
const API_BASE = `https://${API_HOST}`;

function textOf(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${payload.bytes.length} bytes of binary data, ${payload.mediaType}]`;
}

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads back a reasoning block this adapter stored, exactly as the API returned it. */
function reasoningBlock(content: Payload): Anthropic.ThinkingBlockParam | Anthropic.RedactedThinkingBlockParam | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(textOf(content));
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  if (raw['type'] === 'thinking' && typeof raw['thinking'] === 'string' && typeof raw['signature'] === 'string') {
    return { type: 'thinking', thinking: raw['thinking'], signature: raw['signature'] };
  }
  if (raw['type'] === 'redacted_thinking' && typeof raw['data'] === 'string') {
    return { type: 'redacted_thinking', data: raw['data'] };
  }
  return undefined;
}

function toolInput(args: Payload): unknown {
  try {
    return JSON.parse(textOf(args));
  } catch {
    // What the model sent did not parse then either; it is replayed as an empty input,
    // and its error result says why.
    return {};
  }
}

function assistantBlocks(message: AssistantMessage): Anthropic.ContentBlockParam[] {
  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const part of message.parts) {
    switch (part.kind) {
      case 'Text':
        if (part.text !== '') blocks.push({ type: 'text', text: part.text });
        break;
      case 'ToolUse':
        blocks.push({ type: 'tool_use', id: part.call, name: part.name, input: toolInput(part.args) });
        break;
      case 'Reasoning': {
        // Reasoning is replayed only to the vendor that produced it (9.3).
        if (part.provider !== 'anthropic') break;
        const block = reasoningBlock(part.content);
        if (block !== undefined) blocks.push(block);
        break;
      }
    }
  }
  return blocks;
}

/**
 * Puts the results of configured queries after the conversation (F7). They change
 * from one request to the next, so the cache breakpoint goes on the last block
 * before them: what is cached is the conversation, which only grows.
 */
function withInjected(messages: Anthropic.MessageParam[], injected: readonly InjectedData[]): Anthropic.MessageParam[] {
  if (injected.length === 0) return messages;
  const last = messages[messages.length - 1];
  if (last !== undefined && typeof last.content !== 'string') {
    const block = last.content[last.content.length - 1];
    if (block !== undefined && (block.type === 'text' || block.type === 'tool_result' || block.type === 'tool_use')) {
      block.cache_control = { type: 'ephemeral' };
    }
  }
  return [
    ...messages,
    {
      role: 'user',
      content: injected.map((entry) => ({
        type: 'text' as const,
        text: `<data label=${JSON.stringify(`Facts: ${entry.name}`)}>\n${textOf(entry.content)}\n</data>`,
      })),
    },
  ];
}

/** An image the log names by hash, as the Messages API takes it: its bytes inline (PJ3). */
function imageBlocks(images: readonly ImageRef[], bytesOf: (image: ImageRef) => Uint8Array): Anthropic.ImageBlockParam[] {
  return images.map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: toBase64(bytesOf(image)) } }));
}

function messagesOf(items: readonly ContextItem[], bytesOf: (image: ImageRef) => Uint8Array): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = [];
  for (const item of items) {
    switch (item.kind) {
      case 'User':
        // Images before the text that asks about them, as the API's guide advises.
        messages.push({ role: 'user', content: [...imageBlocks(item.images, bytesOf), { type: 'text', text: item.text }] });
        break;
      case 'Note':
        messages.push({ role: 'user', content: [{ type: 'text', text: `<system-note>\n${item.text}\n</system-note>` }] });
        break;
      case 'Data':
        messages.push({
          role: 'user',
          content: [{ type: 'text', text: `<data label=${JSON.stringify(item.label)}>\n${textOf(item.content)}\n</data>` }],
        });
        break;
      case 'Assistant': {
        const content = assistantBlocks(item.message);
        if (content.length > 0) messages.push({ role: 'assistant', content });
        break;
      }
      case 'ToolResults':
        // All results of one assistant message go back in a single user message.
        messages.push({
          role: 'user',
          content: item.results.map(
            (result): Anthropic.ToolResultBlockParam => ({
              type: 'tool_result',
              tool_use_id: result.call,
              // A result that showed an image (a `read_file` of one) carries it in the result itself.
              content: result.images.length === 0 ? textOf(result.content) : [{ type: 'text', text: textOf(result.content) }, ...imageBlocks(result.images, bytesOf)],
              is_error: result.status === 'Error',
            }),
          ),
        });
        break;
    }
  }
  return messages;
}

function toolsOf(request: ModelRequest): Anthropic.Tool[] {
  return request.tools.map((tool): Anthropic.Tool => {
    const schema: unknown = JSON.parse(toJsonSchema(tool.input));
    if (!isRecord(schema) || schema['type'] !== 'object') {
      throw new Error(`tool "${tool.name}": its input shape is not a structure, so it cannot be offered to the model`);
    }
    return {
      name: tool.name,
      description: tool.description,
      input_schema: { ...schema, type: 'object' },
      // Inputs stream as they are generated; every one is validated by the tool's codec before use.
      eager_input_streaming: true,
    };
  });
}

function tokens(value: number | null | undefined): TokenCount {
  const count = value ?? 0;
  if (TokenCount.is(count)) return count;
  throw new Error(`the API reported a malformed token count: ${count}`);
}

const CUT_OFF = 'the response ended before this call was complete, so it was not run';

function parseMessage(message: Anthropic.Message, context: ModelCallContext): Result<AssistantMessage, ModelFailure> {
  let stop: StopCause;
  switch (message.stop_reason) {
    case 'end_turn':
    case 'stop_sequence':
      stop = { kind: 'EndTurn' };
      break;
    case 'tool_use':
      stop = { kind: 'ToolUse' };
      break;
    case 'max_tokens':
    case 'model_context_window_exceeded':
      stop = { kind: 'MaxOutputTokens' };
      break;
    case 'refusal': {
      const details = message.stop_details;
      stop = { kind: 'Refusal', detail: details === null || details === undefined ? 'refused' : details.explanation === null || details.explanation === undefined || details.explanation === '' ? (details.category ?? 'refused') : `${details.category ?? 'refused'}: ${details.explanation}` };
      break;
    }
    case 'pause_turn':
    case null:
      return err({ kind: 'ResponseUnparseable', path: '$.stop_reason', expected: 'a final stop reason', found: String(message.stop_reason) });
  }
  // A call inside a response that was cut off or refused may be incomplete. It is never run.
  const complete = stop.kind === 'EndTurn' || stop.kind === 'ToolUse';

  const parts: AssistantPart[] = [];
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        parts.push({ kind: 'Text', text: block.text });
        break;
      case 'tool_use': {
        const call = CallId.parse(block.id);
        if (!call.ok) return err({ kind: 'ResponseUnparseable', path: '$.content[].id', expected: call.error.expected, found: block.id });
        const args = jsonPayload(JSON.stringify(block.input ?? {}));
        const invocation = complete
          ? context.parseToolCall(block.name, args)
          : ({ kind: 'Invalid', tool: block.name, args, problem: CUT_OFF } as const);
        parts.push({ kind: 'ToolUse', call: call.value, name: block.name, args, invocation });
        break;
      }
      case 'thinking':
      case 'redacted_thinking':
        // Stored opaquely and replayed unchanged (D24, 9.3).
        parts.push({ kind: 'Reasoning', provider: 'anthropic', content: jsonPayload(JSON.stringify(block)) });
        break;
      default:
        return err({ kind: 'ResponseUnparseable', path: '$.content[].type', expected: 'text, tool_use or thinking', found: block.type });
    }
  }
  return ok({
    parts,
    stop,
    usage: {
      input: tokens(message.usage.input_tokens),
      output: tokens(message.usage.output_tokens),
      cacheRead: tokens(message.usage.cache_read_input_tokens),
      cacheWrite: tokens(message.usage.cache_creation_input_tokens),
    },
  });
}

function failureOf(cause: unknown): ModelFailure {
  // A connection error has no status; its cause, often the egress proxy's, says what went wrong.
  const status = cause instanceof Anthropic.APIError && typeof cause.status === 'number' ? cause.status : undefined;
  return providerFailureOf(cause, status);
}

export function anthropicProvider(): ModelProvider {
  return {
    name: 'anthropic',
    call: async (request, context) => {
      // No retries here: repeating a request is the session's decision, bounded and logged (principle 2).
      // The address is stated here so that nothing in the environment can redirect the request.
      // C1.3: so is every option the SDK would otherwise read from a variable; ANTHROPIC_CUSTOM_HEADERS, which no option
      // overrides, is the host's to keep from it.
      const client = new Anthropic({ apiKey: PLACEHOLDER_KEY, baseURL: API_BASE, fetch: context.fetch, maxRetries: 0, webhookKey: null, logLevel: 'off' });
      let tools: Anthropic.Tool[];
      try {
        tools = toolsOf(request);
      } catch (cause) {
        return err({ kind: 'UnsupportedCapability', capability: cause instanceof Error ? cause.message : 'tool definitions' });
      }
      try {
        const stream = client.messages.stream(
          {
            model: request.model.model,
            max_tokens: request.model.maxOutputTokens,
            // The prefix is stable (C5): tools, then system, each request. One explicit
            // breakpoint closes it; the automatic one follows the growing conversation.
            system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
            // With injected results the conversation's breakpoint is set by hand, before them (F7).
            ...(request.injected.length === 0 ? { cache_control: { type: 'ephemeral' as const } } : {}),
            tools,
            thinking: { type: 'adaptive' },
            output_config: { effort: request.model.effort },
            messages: withInjected(messagesOf(request.items, context.image), request.injected),
          },
          // The effect's id travels as the idempotency key, so a call re-issued after a
          // crash carries the same one (8.6). The SDK does not send it by itself.
          { signal: context.signal, headers: { 'Idempotency-Key': context.idempotencyKey } },
        );
        stream.on('text', (delta) => context.onDelta(delta));
        return parseMessage(await stream.finalMessage(), context);
      } catch (cause) {
        return err(failureOf(cause));
      }
    },
  };
}
