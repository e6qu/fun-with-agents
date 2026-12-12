// The model vendors' streamed answers, as each adapter reads them: the
// vendor's SDK parses the server-sent events, and the adapter makes the final
// message an `AssistantMessage` (19.2). The answer is a stream of bytes handed
// to the SDK through the `fetch` the port is given, once whole and once in
// pieces of a few bytes, cut where the bytes of the input say.

import { CallId, Count, EffectId, MicroUsd, ModelName, TokenCount, ToolName, textPayload } from '../../../packages/agent/core/src/index.ts';
import type { AssistantMessage, ModelFailure, ModelRequest, Payload, ProviderName, Result, ToolInvocation } from '../../../packages/agent/core/src/index.ts';
import type { ModelCallContext, ModelProvider } from '../../../packages/agent/ports/src/index.ts';
import { anthropicProvider } from '../../../packages/providers/provider-anthropic/src/index.ts';
import { openaiProvider } from '../../../packages/providers/provider-openai/src/index.ts';
import { bytesInput, holds, same } from '../harness.ts';
import type { Target } from '../harness.ts';
import { mutateBytes, mutateJson, mutateText, randomText } from '../mutate.ts';
import { Random } from '../random.ts';

function must<T>(parsed: Result<T, unknown>): T {
  if (!parsed.ok) throw new Error('a fixed value of the fuzz target does not parse');
  return parsed.value;
}

const TOOL = must(ToolName.parse('read_file'));

export function requestFor(provider: ProviderName): ModelRequest {
  const usd = (value: number): MicroUsd => must(MicroUsd.parse(value));
  const tokens = (value: number): TokenCount => must(TokenCount.parse(value));
  return {
    model: {
      provider,
      model: must(ModelName.parse(provider === 'anthropic' ? 'claude-opus-5-5' : 'gpt-test')),
      maxOutputTokens: must(Count.parse(8000)),
      effort: 'medium',
      pricing: { inputPerMillion: usd(1), outputPerMillion: usd(1), cacheReadPerMillion: usd(1), cacheWritePerMillion: usd(1) },
    },
    purpose: 'Turn',
    tools: [{ name: TOOL, description: 'Read a file', input: { kind: 'Fields', fields: [{ name: 'path', shape: { kind: 'String' }, presence: 'Required', description: '' }] } }],
    system: 'You are fuzzed.',
    injected: [],
    items: [
      { kind: 'User', text: 'read a.txt', images: [] },
      {
        kind: 'Assistant',
        message: {
          parts: [{ kind: 'ToolUse', call: must(CallId.parse('call_1')), name: 'read_file', args: textPayload('{"path":"a.txt"}'), invocation: { kind: 'Opaque', tool: TOOL, args: textPayload('{"path":"a.txt"}') } }],
          stop: { kind: 'ToolUse' },
          usage: { input: tokens(1), output: tokens(1), cacheRead: tokens(0), cacheWrite: tokens(0) },
        },
      },
      { kind: 'ToolResults', results: [{ call: must(CallId.parse('call_1')), status: 'Ok', content: textPayload('hello'), images: [] }] },
    ],
  };
}

export interface Outcome {
  readonly result: Result<AssistantMessage, ModelFailure>;
  readonly deltas: readonly string[];
  readonly parsed: readonly string[];
}

/** The body as a stream that hands out `pieces` in turn, as a socket would. */
function streamed(pieces: readonly Uint8Array[]): Response {
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const piece = pieces[next];
      next += 1;
      if (piece === undefined) controller.close();
      else controller.enqueue(piece.slice());
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

export async function outcome(provider: ModelProvider, request: ModelRequest, pieces: readonly Uint8Array[]): Promise<Outcome> {
  const deltas: string[] = [];
  const parsed: string[] = [];
  const context: ModelCallContext = {
    idempotencyKey: must(EffectId.parse('main#3:model')),
    signal: new AbortController().signal,
    fetch: () => Promise.resolve(streamed(pieces)),
    parseToolCall: (name: string, args: Payload): ToolInvocation => {
      parsed.push(`${name} ${new TextDecoder().decode(args.bytes)}`);
      const tool = ToolName.parse(name);
      return tool.ok ? { kind: 'Opaque', tool: tool.value, args } : { kind: 'Invalid', tool: name, args, problem: 'no such tool' };
    },
    onDelta: (delta) => deltas.push(delta),
    image: () => {
      throw new Error('the fuzzed requests name no image');
    },
  };
  return { result: await provider.call(request, context), deltas, parsed };
}

/** A seed from the bytes themselves, so that an input is cut the same way each time it is run. */
function seedOf(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash;
}

export function cut(bytes: Uint8Array): Uint8Array[] {
  const random = Random.of(seedOf(bytes), bytes.length);
  const pieces: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; ) {
    const size = random.weighted([[3, 1], [3, random.between(2, 8)], [1, random.between(9, 300)]]);
    pieces.push(bytes.subarray(at, at + size));
    at += size;
  }
  return pieces;
}

const FAILURES: ReadonlySet<ModelFailure['kind']> = new Set(['ProviderError', 'ResponseUnparseable', 'UnsupportedCapability']);

/**
 * Any stream gives a message or a `ModelFailure`, never a throw, and the same
 * one, with the same text streamed and the same calls parsed, however the
 * bytes are cut. A message's usage is in token counts.
 */
async function checkStream(name: string, provider: ModelProvider, request: ModelRequest, bytes: Uint8Array): Promise<void> {
  const whole = await outcome(provider, request, bytes.length === 0 ? [] : [bytes]);
  const pieces = cut(bytes);
  const pieced = await outcome(provider, request, pieces);
  holds(same(whole, pieced), () => `${name}: the answer depends on how the stream is cut (${pieces.length} pieces): ${JSON.stringify(whole).slice(0, 400)} then ${JSON.stringify(pieced).slice(0, 400)}`);
  const { result } = whole;
  if (!result.ok) {
    holds(FAILURES.has(result.error.kind), () => `${name}: a failure of no known kind: ${JSON.stringify(result.error)}`);
    return;
  }
  const { usage } = result.value;
  for (const count of [usage.input, usage.output, usage.cacheRead, usage.cacheWrite]) holds(TokenCount.is(count), () => `${name}: a usage that is not a token count: ${JSON.stringify(usage)}`);
}

// --- server-sent events -------------------------------------------------------------------

const SSE_TOKENS = ['data:', 'data: ', 'event:', 'event: ', 'id: 1', 'retry: 10', ': ping', '\n', '\r', '\r\n', '\n\n', '\r\n\r\n', 'data: [DONE]', '{', '}', '"', ','];

/** One event as a server writes it, in one of the spellings the format allows. */
function eventText(random: Random, type: string, data: string, end: string): string {
  const lines: string[] = [];
  if (random.chance(0.05)) lines.push(': keep-alive');
  if (random.chance(0.98)) lines.push(`event:${random.chance(0.8) ? ' ' : ''}${type}`);
  if (random.chance(0.05)) lines.push('id: 7');
  lines.push(`data:${random.chance(0.9) ? ' ' : ''}${data}`);
  return lines.map((line) => `${line}${end}`).join('') + end;
}

function sseBody(random: Random, events: readonly unknown[]): string {
  const end = random.weighted([[8, '\n'], [2, '\r\n'], [1, '\r']]);
  return events.map((event) => {
    const type: unknown = Reflect.get(event as object, 'type');
    return eventText(random, typeof type === 'string' ? type : (JSON.stringify(type) ?? 'undefined'), JSON.stringify(event), end);
  }).join('');
}

/** A stream of valid events, then changed: as events, as text, or as bytes. */
export function generateStream(random: Random, events: readonly unknown[], words: readonly string[]): Uint8Array {
  const encoder = new TextEncoder();
  return random.weighted<() => Uint8Array>([
    [3, () => encoder.encode(sseBody(random, events))],
    [4, () => {
      const changed = [...events];
      for (let i = random.weighted([[4, 1], [1, random.between(2, 4)]]); i > 0 && changed.length > 0; i--) {
        const at = random.below(changed.length);
        changed[at] = random.weighted<() => unknown>([
          [5, () => mutateJson(random, changed[at], words)],
          [1, () => changed[random.below(changed.length)]],
        ])();
      }
      if (random.chance(0.1) && changed.length > 0) changed.splice(random.below(changed.length), 1);
      return encoder.encode(sseBody(random, changed.filter((event) => typeof event === 'object' && event !== null)));
    }],
    [2, () => encoder.encode(mutateText(random, sseBody(random, events), [...SSE_TOKENS, ...words.map((word) => JSON.stringify(word))]))],
    [1, () => mutateBytes(random, encoder.encode(sseBody(random, events)))],
    [1, () => encoder.encode(randomText(random, random.size(20, 400)))],
  ])();
}

// --- Anthropic ----------------------------------------------------------------------------

export const ANTHROPIC_WORDS = [
  'message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop', 'ping', 'error',
  'text', 'text_delta', 'thinking', 'thinking_delta', 'signature_delta', 'redacted_thinking', 'tool_use', 'input_json_delta', 'citations_delta',
  'end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'refusal', 'pause_turn', 'model_context_window_exceeded',
  'index', 'delta', 'content_block', 'usage', 'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
  'stop_reason', 'stop_details', 'partial_json', 'id', 'name', 'input', 'toolu_1', 'read_file', '{"path":', '"b.txt"}', '{', '}',
];

export function anthropicTurn(random: Random): unknown[] {
  const events: unknown[] = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: random.between(0, 5000), output_tokens: 0, cache_read_input_tokens: random.chance(0.5) ? random.between(0, 5000) : null, cache_creation_input_tokens: random.chance(0.5) ? random.between(0, 5000) : null } } },
  ];
  let calls = 0;
  const blocks = random.size(3, 12);
  for (let index = 0; index < blocks; index++) {
    const kind = random.weighted([[4, 'text'], [2, 'thinking'], [2, 'tool_use'], [1, 'redacted_thinking']]);
    if (random.chance(0.1)) events.push({ type: 'ping' });
    switch (kind) {
      case 'text':
        events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        for (let i = random.size(3, 30); i > 0; i--) events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: randomText(random, random.size(6, 60)) } });
        break;
      case 'thinking':
        events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
        for (let i = random.size(2, 10); i > 0; i--) events.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: randomText(random, random.size(6, 60)) } });
        events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: `sig-${index}` } });
        break;
      case 'redacted_thinking':
        events.push({ type: 'content_block_start', index, content_block: { type: 'redacted_thinking', data: 'opaque' } });
        break;
      default: {
        calls += 1;
        events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${index}`, name: random.pick(['read_file', 'read_file', 'no_such', 'a b']), input: {} } });
        const json = JSON.stringify({ path: randomText(random, random.size(4, 40)), n: random.below(100) });
        for (let at = 0; at < json.length; ) {
          const size = random.between(1, 12);
          events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(at, at + size) } });
          at += size;
        }
      }
    }
    events.push({ type: 'content_block_stop', index });
  }
  const stop = random.weighted([[4, calls > 0 ? 'tool_use' : 'end_turn'], [1, 'max_tokens'], [1, 'stop_sequence'], [1, 'refusal'], [1, 'pause_turn']]);
  events.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null, ...(stop === 'refusal' && random.chance(0.5) ? { stop_details: { type: 'refusal', category: 'cyber', explanation: 'no' } } : {}) }, usage: { output_tokens: random.between(0, 5000) } });
  events.push({ type: 'message_stop' });
  if (random.chance(0.05)) events.splice(random.between(1, events.length - 1), 0, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
  return events;
}

const anthropic: Target = {
  name: 'provider.anthropic',
  about: "Anthropic's streamed Messages API answers, through its SDK and the adapter, cut at any byte",
  generate: (random) => generateStream(random, anthropicTurn(random), ANTHROPIC_WORDS),
  check: (input) => checkStream('provider.anthropic', anthropicProvider(), requestFor('anthropic'), bytesInput(input)),
};

// --- OpenAI -------------------------------------------------------------------------------

export const OPENAI_WORDS = [
  'response.created', 'response.in_progress', 'response.output_item.added', 'response.output_item.done', 'response.content_part.added', 'response.content_part.done',
  'response.output_text.delta', 'response.output_text.done', 'response.function_call_arguments.delta', 'response.function_call_arguments.done',
  'response.completed', 'response.incomplete', 'response.failed', 'error', 'refusal', 'response.refusal.delta',
  'message', 'function_call', 'reasoning', 'output_text', 'completed', 'incomplete', 'in_progress', 'failed', 'max_output_tokens', 'content_filter',
  'output_index', 'content_index', 'item_id', 'sequence_number', 'item', 'part', 'delta', 'response', 'output', 'usage', 'input_tokens', 'output_tokens',
  'input_tokens_details', 'cached_tokens', 'cache_write_tokens', 'call_id', 'arguments', 'encrypted_content', 'server_error', 'rate_limit_exceeded',
];

export function openaiTurn(random: Random): unknown[] {
  const output: unknown[] = [];
  const events: unknown[] = [];
  let sequence = 0;
  const push = (event: { readonly [key: string]: unknown }): void => {
    events.push({ ...event, sequence_number: sequence++ });
  };
  const items = random.size(3, 10);
  const status = random.weighted([[6, 'completed'], [1, 'incomplete'], [1, 'failed']]);
  const input = random.between(0, 5000);
  const cached = random.between(0, input);
  const usage = { input_tokens: input, input_tokens_details: { cached_tokens: cached, ...(random.chance(0.5) ? { cache_write_tokens: random.between(0, input - cached) } : {}) }, output_tokens: random.between(0, 5000), output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0 };
  const base = { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-test', error: null, incomplete_details: null, usage };
  push({ type: 'response.created', response: { ...base, status: 'in_progress', output: [] } });
  for (let index = 0; index < items; index++) {
    const kind = random.weighted([[4, 'message'], [2, 'function_call'], [1, 'reasoning']]);
    if (kind === 'message') {
      const id = `msg_${index}`;
      push({ type: 'response.output_item.added', output_index: index, item: { type: 'message', id, role: 'assistant', status: 'in_progress', content: [] } });
      push({ type: 'response.content_part.added', output_index: index, content_index: 0, item_id: id, part: { type: 'output_text', text: '', annotations: [] } });
      let text = '';
      for (let i = random.size(2, 20); i > 0; i--) {
        const delta = randomText(random, random.size(6, 60));
        text += delta;
        push({ type: 'response.output_text.delta', output_index: index, content_index: 0, item_id: id, delta });
      }
      const content = random.chance(0.05) ? { type: 'refusal', refusal: 'no' } : { type: 'output_text', text, annotations: [] };
      const item = { type: 'message', id, role: 'assistant', status: 'completed', content: [content] };
      if (random.chance(0.7)) push({ type: 'response.output_item.done', output_index: index, item });
      output.push(item);
    } else if (kind === 'function_call') {
      const id = `fc_${index}`;
      const args = JSON.stringify({ path: randomText(random, random.size(4, 30)) });
      const item = { type: 'function_call', id, call_id: random.pick([`call_${index}`, `call_${index}`, '', 'a b']), name: random.pick(['read_file', 'no_such']), arguments: args, status: 'completed' };
      push({ type: 'response.output_item.added', output_index: index, item: { ...item, arguments: '', status: 'in_progress' } });
      push({ type: 'response.function_call_arguments.delta', output_index: index, item_id: id, delta: args });
      if (random.chance(0.7)) push({ type: 'response.output_item.done', output_index: index, item });
      output.push(item);
    } else {
      const item = { type: 'reasoning', id: `rs_${index}`, summary: [], encrypted_content: random.chance(0.8) ? 'enc' : null };
      push({ type: 'response.output_item.added', output_index: index, item });
      if (random.chance(0.7)) push({ type: 'response.output_item.done', output_index: index, item });
      output.push(item);
    }
  }
  const final = {
    ...base,
    status,
    output,
    ...(status === 'incomplete' ? { incomplete_details: { reason: random.pick(['max_output_tokens', 'content_filter']) } } : {}),
    ...(status === 'failed' ? { error: random.chance(0.8) ? { code: random.pick(['server_error', 'rate_limit_exceeded', 'invalid_prompt']), message: 'm' } : null } : {}),
  };
  push({ type: `response.${status}`, response: final });
  return events;
}

const openai: Target = {
  name: 'provider.openai',
  about: "OpenAI's streamed Responses API answers, through its SDK and the adapter, cut at any byte",
  generate: (random) => generateStream(random, openaiTurn(random), OPENAI_WORDS),
  check: (input) => checkStream('provider.openai', openaiProvider(), requestFor('openai'), bytesInput(input)),
};

export const providerTargets: readonly Target[] = [anthropic, openai];
