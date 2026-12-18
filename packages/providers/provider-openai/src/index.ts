// The OpenAI adapter (D13, A6, A7): performs model-call effects with the
// official SDK's Responses API. It translates between the
// core's one message format and the vendor's, and is the boundary where the
// vendor's response is parsed into an `AssistantMessage` (19.2).
//
// The SDK is given the egress proxy's `fetch` and a placeholder key (E10).
// Requests are stateless (`store: false`): the event log is the only history,
// and reasoning items are carried as opaque encrypted content (9.3).

import { chatProvider } from './chat.ts';
import { CUT_OFF, REFUSED, failureOf, isRecord, sdk, textOf, toolsOf, unparseable, usageOf } from './common.ts';
import type { ResponseInputItem, ResponseInputImage, FunctionTool, Response as ApiResponse } from 'openai/resources/responses/responses';
import { CHAT_SOURCES, RESPONSE_SOURCES, modelEndpoint, CallId, err, jsonPayload, ok, toBase64 } from '@fwa/core';
import type { AssistantMessage, AssistantPart, ContextItem, ImageRef, ModelFailure, ModelRequest, ModelRef, Payload, Result, StopCause } from '@fwa/core';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';

export { chatProvider };
export { localProviders } from './chat.ts';
export { API_HOST, PLACEHOLDER_KEY } from './common.ts';

function reasoningItem(content: Payload, model: ModelRef): ResponseInputItem | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(textOf(content));
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || raw['baseUrl'] !== model.baseUrl || raw['type'] !== 'reasoning' || typeof raw['id'] !== 'string') return undefined;
  const encrypted = raw['encrypted_content'];
  if (typeof encrypted !== 'string') return undefined;
  return { type: 'reasoning', id: raw['id'], summary: [], encrypted_content: encrypted };
}

/** An image the log names by hash, as the Responses API takes it: a data URL holding its bytes (PJ3). */
function imageParts(images: readonly ImageRef[], bytesOf: (image: ImageRef) => Uint8Array): ResponseInputImage[] {
  return images.map((image) => ({ type: 'input_image', detail: 'auto', image_url: `data:${image.mediaType};base64,${toBase64(bytesOf(image))}` }));
}

function inputOf(model: ModelRef, items: readonly ContextItem[], bytesOf: (image: ImageRef) => Uint8Array): ResponseInputItem[] {
  const input: ResponseInputItem[] = [];
  for (const item of items) {
    switch (item.kind) {
      case 'User':
        if (item.images.length === 0) input.push({ role: 'user', content: item.text });
        else input.push({ role: 'user', content: [...imageParts(item.images, bytesOf), { type: 'input_text', text: item.text }] });
        break;
      case 'Note':
        input.push({ role: 'developer', content: item.text });
        break;
      case 'Data':
        input.push({ role: 'user', content: `<data label=${JSON.stringify(item.label)}>\n${textOf(item.content)}\n</data>` });
        break;
      case 'Assistant':
        for (const part of item.message.parts) {
          switch (part.kind) {
            case 'Text':
              if (part.text !== '') input.push({ role: 'assistant', content: part.text });
              break;
            case 'ToolUse':
              input.push({ type: 'function_call', call_id: part.call, name: part.name, arguments: textOf(part.args) });
              break;
            case 'Reasoning': {
              // Reasoning is replayed only to the vendor that produced it (9.3).
              if (part.provider !== model.provider) break;
              const reasoning = reasoningItem(part.content, model);
              if (reasoning !== undefined) input.push(reasoning);
              break;
            }
          }
        }
        break;
      case 'ToolResults':
        for (const result of item.results) {
          const text = textOf(result.content);
          const output = result.status === 'Error' ? `Error: ${text}` : text;
          // A result that showed an image (a `read_file` of one) carries it in the output itself.
          input.push({
            type: 'function_call_output',
            call_id: result.call,
            output: result.images.length === 0 ? output : [{ type: 'input_text', text: output }, ...imageParts(result.images, bytesOf)],
          });
        }
        break;
    }
  }
  return input;
}

/**
 * The status a failed response stands for, so that the session repeats only
 * what may succeed when repeated: a server error or a timeout, and a rate
 * limit. Anything else is about the request itself, and fails the same way again.
 */
function failedStatus(code: string): number {
  switch (code) {
    case 'server_error':
      return 500;
    case 'vector_store_timeout':
      return 504;
    case 'rate_limit_exceeded':
      return 429;
    default:
      return 400;
  }
}

function failure(error: unknown): Result<never, ModelFailure> {
  // A failure that does not say what it was is taken as the server's.
  if (error === null || error === undefined) return err({ kind: 'ProviderError', status: 500, detail: 'the response failed', retried: 0 });
  if (!isRecord(error)) return unparseable('$.error', "the failure's code and message", error);
  const code = error['code'];
  const message = error['message'];
  if (typeof code !== 'string') return unparseable('$.error.code', 'text', code);
  if (typeof message !== 'string') return unparseable('$.error.message', 'text', message);
  return err({ kind: 'ProviderError', status: failedStatus(code), detail: `${code}: ${message}`, retried: 0 });
}

type Item = { readonly [key: string]: unknown };

/** A message item's content parts, each with its type checked. */
function contentOf(item: Item): Result<readonly Item[], ModelFailure> {
  const content = item['content'];
  if (!Array.isArray(content)) return unparseable('$.output[].content', 'a list', content);
  const parts: Item[] = [];
  for (const part of content) {
    if (!isRecord(part)) return unparseable('$.output[].content[]', 'a content part', part);
    const type = part['type'];
    if (type !== 'output_text' && type !== 'refusal') return unparseable('$.output[].content[].type', 'output_text or refusal', type);
    const text = part[type === 'output_text' ? 'text' : 'refusal'];
    if (typeof text !== 'string') return unparseable(`$.output[].content[].${type === 'output_text' ? 'text' : 'refusal'}`, 'text', text);
    parts.push(part);
  }
  return ok(parts);
}

/** The SDK's final response, read as what it is: the vendor's JSON, which the SDK's types do not check. */
function parseResponse(response: unknown, context: ModelCallContext, model: ModelRef): Result<AssistantMessage, ModelFailure> {
  if (!isRecord(response)) return unparseable('$', 'a response', response);
  const status = response['status'];
  if (status === 'failed') return failure(response['error']);
  if (status !== 'completed' && status !== 'incomplete') return unparseable('$.status', 'completed or incomplete', status);
  if (response['error'] != null) return unparseable('$.error', 'no error for a successful response', response['error']);
  if (status === 'completed' && response['incomplete_details'] != null) return unparseable('$.incomplete_details', 'no incomplete details for a completed response', response['incomplete_details']);
  const output = response['output'];
  if (!Array.isArray(output)) return unparseable('$.output', 'a list', output);
  const items: Item[] = [];
  for (const item of output) {
    if (!isRecord(item)) return unparseable('$.output[]', 'an output item', item);
    if (status === 'completed' && item['status'] !== undefined && item['status'] !== 'completed') return unparseable('$.output[].status', 'completed', item['status']);
    if (item['type'] === 'message' && item['role'] !== undefined && item['role'] !== 'assistant') return unparseable('$.output[].role', 'assistant', item['role']);
    items.push(item);
  }
  // A refusal may come after a call in the output, so it is looked for first: no call of a refused response is run.
  let refusal: string | undefined;
  for (const item of items) {
    if (item['type'] !== 'message') continue;
    const content = contentOf(item);
    if (!content.ok) return content;
    for (const part of content.value) {
      if (part['type'] === 'refusal' && typeof part['refusal'] === 'string' && !refusal) refusal = part['refusal'];
    }
  }
  const complete = status === 'completed' && refusal === undefined;
  const parts: AssistantPart[] = [];
  let calls = 0;
  for (const item of items) {
    switch (item['type']) {
      case 'message': {
        const content = contentOf(item);
        if (!content.ok) return content;
        for (const part of content.value) if (part['type'] === 'output_text' && typeof part['text'] === 'string') parts.push({ kind: 'Text', text: part['text'] });
        break;
      }
      case 'function_call': {
        const id = item['call_id'];
        const name = item['name'];
        const text = item['arguments'];
        if (typeof id !== 'string') return unparseable('$.output[].call_id', 'text', id);
        const call = CallId.parse(id);
        if (!call.ok) return err({ kind: 'ResponseUnparseable', path: '$.output[].call_id', expected: call.error.expected, found: call.error.found });
        if (typeof name !== 'string') return unparseable('$.output[].name', 'text', name);
        if (typeof text !== 'string') return unparseable('$.output[].arguments', 'text', text);
        const args = jsonPayload(text);
        // A call inside a response that was cut off may be incomplete, and one inside a refusal was not meant. Neither is run.
        const invocation = complete ? context.parseToolCall(name, args) : ({ kind: 'Invalid', tool: name, args, problem: refusal === undefined ? CUT_OFF : REFUSED } as const);
        parts.push({ kind: 'ToolUse', call: call.value, name, args, invocation });
        calls++;
        break;
      }
      case 'reasoning': {
        const id = item['id'];
        const encrypted = item['encrypted_content'];
        if (typeof id !== 'string') return unparseable('$.output[].id', 'text', id);
        if (encrypted !== null && encrypted !== undefined && typeof encrypted !== 'string') return unparseable('$.output[].encrypted_content', 'text', encrypted);
        // Stored opaquely and replayed unchanged (D24, 9.3).
        parts.push({ kind: 'Reasoning', provider: model.provider, content: jsonPayload(JSON.stringify({ type: 'reasoning', id, encrypted_content: encrypted ?? null, baseUrl: model.baseUrl })) });
        break;
      }
      default:
        return unparseable('$.output[].type', 'message, function_call or reasoning', item['type']);
    }
  }

  let stop: StopCause;
  if (refusal !== undefined) stop = { kind: 'Refusal', detail: refusal || 'refused' };
  else if (!complete) {
    const details = response['incomplete_details'];
    const reason = isRecord(details) ? details['reason'] : details;
    if (reason === 'content_filter') stop = { kind: 'Refusal', detail: 'content filter' };
    else if (reason === 'max_output_tokens') stop = { kind: 'MaxOutputTokens' };
    else return unparseable('$.incomplete_details.reason', 'max_output_tokens or content_filter', reason);
  } else stop = calls > 0 ? { kind: 'ToolUse' } : { kind: 'EndTurn' };

  const usage = usageOf(response['usage'], model.provider === 'responses');
  if (!usage.ok) return usage;
  return ok({ parts, stop, usage: usage.value });
}

export function openaiProviders(): ModelProvider[] {
  return [...RESPONSE_SOURCES.map(openaiProvider), ...CHAT_SOURCES.map(chatProvider)];
}

export function openaiProvider(name: (typeof RESPONSE_SOURCES)[number] = 'openai'): ModelProvider {
  return {
    name,
    call: async (request, context) => {
      const endpoint = modelEndpoint(name, request.model.baseUrl);
      if (!endpoint.ok || request.model.provider !== name) return err({ kind: 'UnsupportedCapability', capability: 'Responses endpoint for this provider' });
      const client = sdk(endpoint.value.baseUrl, context);
      let tools: FunctionTool[];
      try {
        tools = toolsOf(request);
      } catch (cause) {
        return err({ kind: 'UnsupportedCapability', capability: cause instanceof Error ? cause.message : 'tool definitions' });
      }
      let response: ApiResponse;
      try {
        const stream = client.responses.stream(
          {
            model: request.model.model,
            instructions: request.system,
            // Configured query results follow the conversation (F7), so the prefix the provider caches stays the conversation.
            input: [
              ...inputOf(request.model, request.items, context.image),
              ...request.injected.map((entry): ResponseInputItem => ({
                role: 'user',
                content: `<data label=${JSON.stringify(`Facts: ${entry.name}`)}>\n${textOf(entry.content)}\n</data>`,
              })),
            ],
            tools,
            max_output_tokens: request.model.maxOutputTokens,
            store: false,
            ...(name === 'openai' ? { reasoning: { effort: request.model.effort }, include: ['reasoning.encrypted_content' as const] } : {}),
          },
          // The effect's id travels as the idempotency key, so a call re-issued after a
          // crash carries the same one (8.6). The SDK does not send it by itself.
          { signal: context.signal, headers: { 'Idempotency-Key': context.idempotencyKey, ...(name === 'openai' ? {} : { authorization: null }) } },
        );
        stream.on('response.output_text.delta', (event) => context.onDelta(event.delta));
        response = await stream.finalResponse();
      } catch (cause) {
        return err(failureOf(cause));
      }
      return parseResponse(response, context, request.model);
    },
  };
}
