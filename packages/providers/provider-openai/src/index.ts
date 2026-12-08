// The OpenAI adapter (D13, A6, A7): performs model-call effects with the
// official SDK's Responses API and nothing else. It translates between the
// core's one message format and the vendor's, and is the boundary where the
// vendor's response is parsed into an `AssistantMessage` (19.2).
//
// The SDK is given the egress proxy's `fetch` and a placeholder key (E10).
// Requests are stateless (`store: false`): the event log is the only history,
// and reasoning items are carried as opaque encrypted content (9.3).

import OpenAI from 'openai';
import type { ResponseInputItem, ResponseInputImage, FunctionTool, Response as ApiResponse } from 'openai/resources/responses/responses';
import { CallId, TokenCount, err, jsonPayload, ok, toBase64, utf8Decode } from '@fwa/core';
import type { AssistantMessage, AssistantPart, ContextItem, ImageRef, ModelFailure, ModelRequest, Payload, Result, StopCause } from '@fwa/core';
import { toJsonSchema } from '@fwa/codec';
import { providerFailureOf } from '@fwa/core';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';

/** What the SDK is told its key is. The egress proxy replaces it on the way out. */
export const PLACEHOLDER_KEY = 'placeholder-replaced-by-the-egress-proxy';

/** The one host this adapter talks to. The egress rules and the secret binding name the same host. */
export const API_HOST = 'api.openai.com';
const API_BASE = `https://${API_HOST}/v1`;

function textOf(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${payload.bytes.length} bytes of binary data, ${payload.mediaType}]`;
}

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads back a reasoning item this adapter stored. */
function reasoningItem(content: Payload): ResponseInputItem | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(textOf(content));
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || raw['type'] !== 'reasoning' || typeof raw['id'] !== 'string') return undefined;
  const encrypted = raw['encrypted_content'];
  if (typeof encrypted !== 'string') return undefined;
  return { type: 'reasoning', id: raw['id'], summary: [], encrypted_content: encrypted };
}

/** An image the log names by hash, as the Responses API takes it: a data URL holding its bytes (PJ3). */
function imageParts(images: readonly ImageRef[], bytesOf: (image: ImageRef) => Uint8Array): ResponseInputImage[] {
  return images.map((image) => ({ type: 'input_image', detail: 'auto', image_url: `data:${image.mediaType};base64,${toBase64(bytesOf(image))}` }));
}

function inputOf(items: readonly ContextItem[], bytesOf: (image: ImageRef) => Uint8Array): ResponseInputItem[] {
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
              if (part.provider !== 'openai') break;
              const reasoning = reasoningItem(part.content);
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

function toolsOf(request: ModelRequest): FunctionTool[] {
  return request.tools.map((tool): FunctionTool => {
    const schema: unknown = JSON.parse(toJsonSchema(tool.input));
    if (!isRecord(schema) || schema['type'] !== 'object') {
      throw new Error(`tool "${tool.name}": its input shape is not a structure, so it cannot be offered to the model`);
    }
    // Not strict: optional fields are left out by the model, and every input is
    // validated by the tool's own codec before use.
    return { type: 'function', name: tool.name, description: tool.description, parameters: { ...schema }, strict: false };
  });
}

function tokens(value: number): TokenCount {
  if (TokenCount.is(value)) return value;
  throw new Error(`the API reported a malformed token count: ${value}`);
}

const CUT_OFF = 'the response ended before this call was complete, so it was not run';
const REFUSED = 'the response was a refusal, so this call was not run';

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

function parseResponse(response: ApiResponse, context: ModelCallContext): Result<AssistantMessage, ModelFailure> {
  if (response.status === 'failed') {
    const error = response.error;
    // A failure that does not say what it was is taken as the server's.
    if (error === null) return err({ kind: 'ProviderError', status: 500, detail: 'the response failed', retried: 0 });
    return err({ kind: 'ProviderError', status: failedStatus(error.code), detail: `${error.code}: ${error.message}`, retried: 0 });
  }
  if (response.status !== 'completed' && response.status !== 'incomplete') {
    return err({ kind: 'ResponseUnparseable', path: '$.status', expected: 'completed or incomplete', found: String(response.status) });
  }
  // A refusal may come after a call in the output, so it is looked for first: no call of a refused response is run.
  let refusal = '';
  for (const item of response.output) {
    if (item.type !== 'message') continue;
    for (const content of item.content) if (content.type === 'refusal') refusal = content.refusal;
  }
  const complete = response.status === 'completed' && refusal === '';
  const parts: AssistantPart[] = [];
  let calls = 0;
  for (const item of response.output) {
    switch (item.type) {
      case 'message':
        for (const content of item.content) if (content.type === 'output_text') parts.push({ kind: 'Text', text: content.text });
        break;
      case 'function_call': {
        const call = CallId.parse(item.call_id);
        if (!call.ok) return err({ kind: 'ResponseUnparseable', path: '$.output[].call_id', expected: call.error.expected, found: item.call_id });
        const args = jsonPayload(item.arguments);
        // A call inside a response that was cut off may be incomplete, and one inside a refusal was not meant. Neither is run.
        const invocation = complete ? context.parseToolCall(item.name, args) : ({ kind: 'Invalid', tool: item.name, args, problem: refusal === '' ? CUT_OFF : REFUSED } as const);
        parts.push({ kind: 'ToolUse', call: call.value, name: item.name, args, invocation });
        calls++;
        break;
      }
      case 'reasoning':
        // Stored opaquely and replayed unchanged (D24, 9.3).
        parts.push({ kind: 'Reasoning', provider: 'openai', content: jsonPayload(JSON.stringify({ type: 'reasoning', id: item.id, encrypted_content: item.encrypted_content ?? null })) });
        break;
      default:
        return err({ kind: 'ResponseUnparseable', path: '$.output[].type', expected: 'message, function_call or reasoning', found: item.type });
    }
  }

  let stop: StopCause;
  if (refusal !== '') stop = { kind: 'Refusal', detail: refusal };
  else if (!complete) {
    const reason = response.incomplete_details?.reason;
    if (reason === 'content_filter') stop = { kind: 'Refusal', detail: 'content filter' };
    else if (reason === 'max_output_tokens') stop = { kind: 'MaxOutputTokens' };
    else return err({ kind: 'ResponseUnparseable', path: '$.incomplete_details.reason', expected: 'max_output_tokens or content_filter', found: String(reason) });
  } else stop = calls > 0 ? { kind: 'ToolUse' } : { kind: 'EndTurn' };

  const usage = response.usage;
  if (usage === undefined) return err({ kind: 'ResponseUnparseable', path: '$.usage', expected: 'token usage', found: 'nothing' });
  // The input count includes the tokens read from the cache and those written to it, which are priced apart.
  const cached = usage.input_tokens_details.cached_tokens;
  // Left out where nothing was written, whatever the SDK's type says; read as `openAICache` reads it for the decision service.
  const reportedWritten: number | undefined = usage.input_tokens_details.cache_write_tokens;
  const written = reportedWritten ?? 0;
  if (cached + written > usage.input_tokens) {
    return err({ kind: 'ResponseUnparseable', path: '$.usage.input_tokens_details', expected: 'cached and written tokens within the input tokens', found: `${cached} + ${written} of ${usage.input_tokens}` });
  }
  return ok({
    parts,
    stop,
    usage: { input: tokens(usage.input_tokens - cached - written), output: tokens(usage.output_tokens), cacheRead: tokens(cached), cacheWrite: tokens(written) },
  });
}

function failureOf(cause: unknown): ModelFailure {
  // A connection error has no status; its cause, often the egress proxy's, says what went wrong.
  const status = cause instanceof OpenAI.APIError && typeof cause.status === 'number' ? cause.status : undefined;
  return providerFailureOf(cause, status);
}

export function openaiProvider(): ModelProvider {
  return {
    name: 'openai',
    call: async (request, context) => {
      // No retries here: repeating a request is the session's decision, bounded and logged (principle 2).
      // The address is stated here so that nothing in the environment can redirect the request.
      // The SDK refuses to start in a browser or a browser's Worker unless told to, because a key there can be read by
      // the page. This client is given no key: the placeholder is all it holds on any host (E5), so the refusal is lifted.
      // C1.3: every option the SDK would otherwise read from a variable is stated; OPENAI_CUSTOM_HEADERS, which no option
      // overrides, is the host's to keep from it.
      const client = new OpenAI({
        apiKey: PLACEHOLDER_KEY,
        baseURL: API_BASE,
        fetch: context.fetch,
        maxRetries: 0,
        dangerouslyAllowBrowser: true,
        organization: null,
        project: null,
        adminAPIKey: null,
        webhookSecret: null,
        logLevel: 'off',
      });
      let tools: FunctionTool[];
      try {
        tools = toolsOf(request);
      } catch (cause) {
        return err({ kind: 'UnsupportedCapability', capability: cause instanceof Error ? cause.message : 'tool definitions' });
      }
      try {
        const stream = client.responses.stream(
          {
            model: request.model.model,
            instructions: request.system,
            // Configured query results follow the conversation (F7), so the prefix the provider caches stays the conversation.
            input: [
              ...inputOf(request.items, context.image),
              ...request.injected.map((entry): ResponseInputItem => ({
                role: 'user',
                content: `<data label=${JSON.stringify(`Facts: ${entry.name}`)}>\n${textOf(entry.content)}\n</data>`,
              })),
            ],
            tools,
            max_output_tokens: request.model.maxOutputTokens,
            reasoning: { effort: request.model.effort },
            store: false,
            include: ['reasoning.encrypted_content'],
          },
          // The effect's id travels as the idempotency key, so a call re-issued after a
          // crash carries the same one (8.5). The SDK does not send it by itself.
          { signal: context.signal, headers: { 'Idempotency-Key': context.idempotencyKey } },
        );
        stream.on('response.output_text.delta', (event) => context.onDelta(event.delta));
        return parseResponse(await stream.finalResponse(), context);
      } catch (cause) {
        return err(failureOf(cause));
      }
    },
  };
}
