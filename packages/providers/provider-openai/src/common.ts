// Both SDK protocols use the same credentials, usage accounting and tool schemas.
import OpenAI from 'openai';
import { TokenCount, err, ok, providerFailureOf, utf8Decode } from '@fwa/core';
import type { AssistantMessage, ModelFailure, ModelRequest, Payload, Result } from '@fwa/core';
import { toJsonSchema } from '@fwa/codec';
import type { ModelCallContext } from '@fwa/ports';

/** What the SDK is told its key is. The egress proxy replaces it on the way out. */
export const PLACEHOLDER_KEY = 'placeholder-replaced-by-the-egress-proxy';

/** The default host of the direct OpenAI API. */
export const API_HOST = 'api.openai.com';

export function textOf(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${payload.bytes.length} bytes of binary data, ${payload.mediaType}]`;
}

export function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toolsOf(request: ModelRequest) {
  return request.tools.map((tool) => {
    const schema: unknown = JSON.parse(toJsonSchema(tool.input));
    if (!isRecord(schema) || schema['type'] !== 'object') {
      throw new Error(`tool "${tool.name}": its input shape is not a structure, so it cannot be offered to the model`);
    }
    // Not strict: optional fields are left out by the model, and every input is
    // validated by the tool's own codec before use.
    return { type: 'function' as const, name: tool.name, description: tool.description, parameters: { ...schema }, strict: false };
  });
}

/** What the vendor sent where something else was expected, short enough to keep. */
function shown(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

export function unparseable(path: string, expected: string, found: unknown): Result<never, ModelFailure> {
  return err({ kind: 'ResponseUnparseable', path, expected, found: shown(found) });
}

function count(value: unknown, path: string): Result<TokenCount, ModelFailure> {
  return typeof value === 'number' && TokenCount.is(value) ? ok(value) : unparseable(path, 'a token count', value);
}

export const CUT_OFF = 'the response ended before this call was complete, so it was not run';
export const REFUSED = 'the response was a refusal, so this call was not run';

/** The usage as the core counts it: the vendor's input count includes the tokens read from the cache and those written to it, which are priced apart. */
export function usageOf(usage: unknown, optionalCache = false): Result<AssistantMessage['usage'], ModelFailure> {
  if (!isRecord(usage)) return unparseable('$.usage', 'token usage', usage);
  const input = count(usage['input_tokens'], '$.usage.input_tokens');
  if (!input.ok) return input;
  const output = count(usage['output_tokens'], '$.usage.output_tokens');
  if (!output.ok) return output;
  const details = usage['input_tokens_details'] ?? (optionalCache ? {} : undefined);
  if (!isRecord(details)) return unparseable('$.usage.input_tokens_details', 'the input token details', details);
  const cached = count(details['cached_tokens'] ?? (optionalCache ? 0 : undefined), '$.usage.input_tokens_details.cached_tokens');
  if (!cached.ok) return cached;
  // Left out where nothing was written, whatever the SDK's type says; read as `openAICache` reads it for the decision service.
  const reportedWritten = details['cache_write_tokens'];
  const written = count(reportedWritten === undefined ? 0 : reportedWritten, '$.usage.input_tokens_details.cache_write_tokens');
  if (!written.ok) return written;
  const uncached = input.value - cached.value - written.value;
  if (!TokenCount.is(uncached)) {
    return err({ kind: 'ResponseUnparseable', path: '$.usage.input_tokens_details', expected: 'cached and written tokens within the input tokens', found: `${cached.value} + ${written.value} of ${input.value}` });
  }
  return ok({ input: uncached, output: output.value, cacheRead: cached.value, cacheWrite: written.value });
}

export function failureOf(cause: unknown): ModelFailure {
  // A connection error has no status; its cause, often the egress proxy's, says what went wrong.
  const status = cause instanceof OpenAI.APIError && typeof cause.status === 'number' ? cause.status : undefined;
  return providerFailureOf(cause, status);
}

export function sdk(baseURL: string, context: ModelCallContext): OpenAI {
  // No retries here: repeating a request is the session's decision, bounded and logged (principle 2).
  // The address is stated here so that nothing in the environment can redirect the request.
  // The SDK refuses to start in a browser or a browser's Worker unless told to, because a key there can be read by
  // the page. This client is given no key: the placeholder is all it holds on any host (E5), so the refusal is lifted.
  // C1.3: every option the SDK would otherwise read from a variable is stated; OPENAI_CUSTOM_HEADERS, which no option
  // overrides, is the host's to keep from it.
  return new OpenAI({
    apiKey: PLACEHOLDER_KEY,
    baseURL,
    fetch: context.fetch,
    maxRetries: 0,
    dangerouslyAllowBrowser: true,
    organization: null,
    project: null,
    adminAPIKey: null,
    webhookSecret: null,
    logLevel: 'off',
  });
}
