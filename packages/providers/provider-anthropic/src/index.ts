// The Claude adapter (D13, A6, A7): performs model-call effects with the
// official SDK and nothing else. It translates between the core's one message
// format and the Messages API, and is the boundary where the vendor's response
// is parsed into an `AssistantMessage` (19.2).
//
// The SDK is given the egress proxy's `fetch` and a placeholder key (E10): the
// real key is attached by the proxy, by destination, and is never here.

import Anthropic from '@anthropic-ai/sdk';
import { MESSAGE_SOURCES, modelEndpoint, CallId, TokenCount, err, jsonPayload, ok, toBase64, utf8Decode } from '@fwa/core';
import type { AssistantMessage, AssistantPart, ContextItem, ImageRef, InjectedData, ModelFailure, ModelRequest, ModelRef, Payload, Result, StopCause } from '@fwa/core';
import { toJsonSchema } from '@fwa/codec';
import { providerFailureOf } from '@fwa/core';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';

/** What the SDK is told its key is. The egress proxy replaces it on the way out. */
export const PLACEHOLDER_KEY = 'placeholder-replaced-by-the-egress-proxy';

/** The default host of the direct Anthropic API. */
export const API_HOST = 'api.anthropic.com';


function textOf(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${payload.bytes.length} bytes of binary data, ${payload.mediaType}]`;
}

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads back a reasoning block this adapter stored, exactly as the API returned it. */
function reasoningBlock(content: Payload, model: ModelRef): Anthropic.ThinkingBlockParam | Anthropic.RedactedThinkingBlockParam | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(textOf(content));
  } catch {
    return undefined;
  }
  if (model.provider !== 'anthropic') {
    if (!isRecord(raw) || raw['baseUrl'] !== model.baseUrl) return undefined;
    raw = raw['block'];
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

function assistantBlocks(message: AssistantMessage, model: ModelRef): Anthropic.ContentBlockParam[] {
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
        if (part.provider !== model.provider) break;
        const block = reasoningBlock(part.content, model);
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
function withInjected(messages: Anthropic.MessageParam[], injected: readonly InjectedData[], cache: boolean): Anthropic.MessageParam[] {
  if (injected.length === 0) return messages;
  const last = messages[messages.length - 1];
  if (cache && last !== undefined && typeof last.content !== 'string') {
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

function messagesOf(model: ModelRef, items: readonly ContextItem[], bytesOf: (image: ImageRef) => Uint8Array): Anthropic.MessageParam[] {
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
        const content = assistantBlocks(item.message, model);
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
      ...(request.model.provider === 'anthropic' ? { eager_input_streaming: true } : {}),
    };
  });
}

/** What the vendor sent where something else was expected, short enough to keep. */
function shown(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function unparseable(path: string, expected: string, found: unknown): Result<never, ModelFailure> {
  return err({ kind: 'ResponseUnparseable', path, expected, found: shown(found) });
}

/** A count of the message's usage. The API writes null for a cache count that does not apply. */
function tokens(usage: { readonly [key: string]: unknown }, name: string, presence: 'Required' | 'NullForNone'): Result<TokenCount, ModelFailure> {
  const value = usage[name];
  const count = presence === 'NullForNone' && (value === null || value === undefined) ? 0 : value;
  return typeof count === 'number' && TokenCount.is(count) ? ok(count) : unparseable(`$.usage.${name}`, 'a token count', value);
}

function optionalText(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || typeof value === 'string';
}

function refusalDetail(details: unknown): Result<string, ModelFailure> {
  if (details === null || details === undefined) return ok('refused');
  if (!isRecord(details)) return unparseable('$.stop_details', "the refusal's details", details);
  const category = details['category'];
  const explanation = details['explanation'];
  if (!optionalText(category)) return unparseable('$.stop_details.category', 'text', category);
  if (!optionalText(explanation)) return unparseable('$.stop_details.explanation', 'text', explanation);
  const named = category ?? 'refused';
  return ok(explanation === null || explanation === undefined || explanation === '' ? named : `${named}: ${explanation}`);
}

function stopOf(message: { readonly [key: string]: unknown }): Result<StopCause, ModelFailure> {
  const reason = message['stop_reason'];
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return ok({ kind: 'EndTurn' });
    case 'tool_use':
      return ok({ kind: 'ToolUse' });
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return ok({ kind: 'MaxOutputTokens' });
    case 'refusal': {
      const detail = refusalDetail(message['stop_details']);
      return detail.ok ? ok({ kind: 'Refusal', detail: detail.value }) : detail;
    }
    default:
      return unparseable('$.stop_reason', 'a final stop reason', reason);
  }
}

/** A call's arguments. The SDK parses the streamed arguments when they are first read, and throws if they are not JSON. */
function streamedInput(block: { readonly [key: string]: unknown }): Result<Payload, ModelFailure> {
  try {
    const input = block['input'];
    if (!isRecord(input)) return unparseable('$.content[].input', 'a tool input object', input);
    return ok(jsonPayload(JSON.stringify(input)));
  } catch (cause) {
    return unparseable('$.content[].input', "the call's arguments as JSON", cause instanceof Error ? cause.message : cause);
  }
}

const CUT_OFF = 'the response ended before this call was complete, so it was not run';

/** The SDK's final message, read as what it is: the vendor's JSON, which the SDK's types do not check. */
function parseMessage(message: unknown, context: ModelCallContext, model: ModelRef): Result<AssistantMessage, ModelFailure> {
  if (!isRecord(message)) return unparseable('$', 'a message', message);
  if (message['role'] !== 'assistant') return unparseable('$.role', 'assistant', message['role']);
  const stop = stopOf(message);
  if (!stop.ok) return stop;
  // A call inside a response that was cut off or refused may be incomplete. It is never run.
  const complete = stop.value.kind === 'EndTurn' || stop.value.kind === 'ToolUse';

  const content = message['content'];
  if (!Array.isArray(content)) return unparseable('$.content', 'a list', content);
  const hasCalls = content.some((block: unknown) => isRecord(block) && block['type'] === 'tool_use');
  if (complete && hasCalls !== (stop.value.kind === 'ToolUse')) return unparseable('$.stop_reason', 'a stop reason consistent with the tool calls', message['stop_reason']);
  const parts: AssistantPart[] = [];
  for (const block of content) {
    if (!isRecord(block)) return unparseable('$.content[]', 'a content block', block);
    switch (block['type']) {
      case 'text': {
        const text = block['text'];
        if (typeof text !== 'string') return unparseable('$.content[].text', 'text', text);
        parts.push({ kind: 'Text', text });
        break;
      }
      case 'tool_use': {
        const id = block['id'];
        const name = block['name'];
        if (typeof id !== 'string') return unparseable('$.content[].id', 'text', id);
        const call = CallId.parse(id);
        if (!call.ok) return err({ kind: 'ResponseUnparseable', path: '$.content[].id', expected: call.error.expected, found: call.error.found });
        if (typeof name !== 'string') return unparseable('$.content[].name', 'text', name);
        const input = streamedInput(block);
        if (!input.ok) return input;
        const args = input.value;
        const invocation = complete ? context.parseToolCall(name, args) : ({ kind: 'Invalid', tool: name, args, problem: CUT_OFF } as const);
        parts.push({ kind: 'ToolUse', call: call.value, name, args, invocation });
        break;
      }
      case 'thinking':
      case 'redacted_thinking':
        // Stored opaquely and replayed unchanged (D24, 9.3).
        parts.push({ kind: 'Reasoning', provider: model.provider, content: jsonPayload(JSON.stringify(model.provider === 'anthropic' ? block : { baseUrl: model.baseUrl, block })) });
        break;
      default:
        return unparseable('$.content[].type', 'text, tool_use or thinking', block['type']);
    }
  }
  const usage = message['usage'];
  if (!isRecord(usage)) return unparseable('$.usage', 'token usage', usage);
  const input = tokens(usage, 'input_tokens', 'Required');
  if (!input.ok) return input;
  const output = tokens(usage, 'output_tokens', 'Required');
  if (!output.ok) return output;
  const cacheRead = tokens(usage, 'cache_read_input_tokens', 'NullForNone');
  if (!cacheRead.ok) return cacheRead;
  const cacheWrite = tokens(usage, 'cache_creation_input_tokens', 'NullForNone');
  if (!cacheWrite.ok) return cacheWrite;
  return ok({ parts, stop: stop.value, usage: { input: input.value, output: output.value, cacheRead: cacheRead.value, cacheWrite: cacheWrite.value } });
}

function failureOf(cause: unknown): ModelFailure {
  // A connection error has no status; its cause, often the egress proxy's, says what went wrong.
  const status = cause instanceof Anthropic.APIError && typeof cause.status === 'number' ? cause.status : undefined;
  return providerFailureOf(cause, status);
}

export function messageProviders(): ModelProvider[] {
  return MESSAGE_SOURCES.map(anthropicProvider);
}

export function anthropicProvider(name: (typeof MESSAGE_SOURCES)[number] = 'anthropic'): ModelProvider {
  return {
    name,
    call: async (request, context) => {
      // No retries here: repeating a request is the session's decision, bounded and logged (principle 2).
      // The address is stated here so that nothing in the environment can redirect the request.
      // C1.3: so is every option the SDK would otherwise read from a variable; ANTHROPIC_CUSTOM_HEADERS, which no option
      // overrides, is the host's to keep from it.
      const endpoint = modelEndpoint(name, request.model.baseUrl);
      if (!endpoint.ok || name !== request.model.provider) return err({ kind: 'UnsupportedCapability', capability: 'Messages endpoint for this provider' });
      const direct = name === 'anthropic';
      const client = new Anthropic({ apiKey: PLACEHOLDER_KEY, baseURL: endpoint.value.baseUrl, fetch: context.fetch, maxRetries: 0, webhookKey: null, logLevel: 'off' });
      let tools: Anthropic.Tool[];
      try {
        tools = toolsOf(request);
      } catch (cause) {
        return err({ kind: 'UnsupportedCapability', capability: cause instanceof Error ? cause.message : 'tool definitions' });
      }
      let message: Anthropic.Message;
      try {
        const stream = client.messages.stream(
          {
            model: request.model.model,
            max_tokens: request.model.maxOutputTokens,
            // The prefix is stable (C5): tools, then system, each request. One explicit
            // breakpoint closes it; the automatic one follows the growing conversation.
            system: direct ? [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }] : request.system,
            // With injected results the conversation's breakpoint is set by hand, before them (F7).
            ...(direct && request.injected.length === 0 ? { cache_control: { type: 'ephemeral' as const } } : {}),
            ...(direct || tools.length > 0 ? { tools } : {}),
            ...(direct ? { thinking: { type: 'adaptive' as const }, output_config: { effort: request.model.effort } } : {}),
            messages: withInjected(messagesOf(request.model, request.items, context.image), request.injected, direct),
          },
          // The effect's id travels as the idempotency key, so a call re-issued after a
          // crash carries the same one (8.6). The SDK does not send it by itself.
          { signal: context.signal, headers: { 'Idempotency-Key': context.idempotencyKey, ...(name === 'anthropic' ? {} : { authorization: null }) } },
        );
        stream.on('text', (delta) => context.onDelta(delta));
        message = await stream.finalMessage();
      } catch (cause) {
        return err(failureOf(cause));
      }
      return parseMessage(message, context, request.model);
    },
  };
}
