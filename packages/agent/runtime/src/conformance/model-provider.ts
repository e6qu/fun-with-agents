// The conformance suite of the ModelProvider port (5.2, 9.3, section 13:
// "recorded model responses replayed against each host"). A provider is one
// vendor's official SDK behind the port; what it is given back by the vendor
// is a recording replayed through the `fetch` the port is handed, which on a
// real host is the egress proxy's (E10). Every adapter must come to the same
// domain answer from its vendor's recording: the streamed text, the tool call
// parsed at the boundary, the usage, and the reason it stopped. It sends one
// request, carries the effect's id as the idempotency key and no real key,
// repeats nothing, and never runs a tool call cut off at the output limit.
//
// The recordings are of the vendors' wire formats, as their documentation and
// the adapters' own tests give them. No request leaves the process.

import { CallId, Count, EffectId, MicroUsd, ModelName, TokenCount, ToolName, isLocalSource, modelApi, textPayload } from '@fwa/core';
import type { ModelRequest, Payload, ProviderName, ToolInvocation } from '@fwa/core';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';
import { branded, caseList, check, equal, fail, text } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

interface Recording {
  /** Where the vendor's SDK sends a turn. */
  readonly endpoint: string;
  /** The vendor's stream of a turn that says "Reading b.txt" and calls `read_file` on `b.txt`. */
  readonly turn: () => Response;
  /** The same turn cut off at the output limit. */
  readonly cut: () => Response;
  /** The vendor's answer when it is overloaded or limited, and its status. */
  readonly refused: () => Response;
  readonly refusedStatus: number;
  /** The usage the recording reports, as the domain counts it. */
  readonly usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
}

function stream(events: readonly object[]): Response {
  const body = events.map((event) => `event: ${String(Reflect.get(event, 'type'))}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const ANTHROPIC_TURN: readonly object[] = [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-2' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading ' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'b.txt' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_2', name: 'read_file', input: {} } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"b.txt"}' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 30 } },
  { type: 'message_stop' },
];

const OPENAI_FINISHED = {
  id: 'resp_1',
  object: 'response',
  created_at: 1,
  status: 'completed',
  model: 'gpt-test',
  output: [
    { type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'enc2' },
    { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Reading b.txt', annotations: [] }] },
    { type: 'function_call', id: 'fc_1', call_id: 'call_2', name: 'read_file', arguments: '{"path":"b.txt"}', status: 'completed' },
  ],
  usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 0 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 150 },
  error: null,
  incomplete_details: null,
};

const RECORDINGS: { readonly [P in 'anthropic' | 'openai']: Recording } = {
  anthropic: {
    endpoint: 'https://api.anthropic.com/v1/messages',
    turn: () => stream(ANTHROPIC_TURN),
    cut: () => stream(ANTHROPIC_TURN.map((event) => (Reflect.get(event, 'type') === 'message_delta' ? { ...event, delta: { stop_reason: 'max_tokens', stop_sequence: null } } : event))),
    refused: () => new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), { status: 529, headers: { 'content-type': 'application/json' } }),
    refusedStatus: 529,
    usage: { input: 12, output: 30, cacheRead: 100, cacheWrite: 7 },
  },
  openai: {
    endpoint: 'https://api.openai.com/v1/responses',
    turn: () =>
      stream([
        { type: 'response.created', sequence_number: 0, response: { ...OPENAI_FINISHED, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', sequence_number: 2, output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'Reading b.txt' },
        { type: 'response.completed', sequence_number: 4, response: OPENAI_FINISHED },
      ]),
    cut: () => {
      const cut = { ...OPENAI_FINISHED, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };
      return stream([
        { type: 'response.created', sequence_number: 0, response: { ...cut, status: 'in_progress', output: [] } },
        { type: 'response.incomplete', sequence_number: 1, response: cut },
      ]);
    },
    refused: () => new Response(JSON.stringify({ error: { message: 'Rate limit', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }), { status: 429, headers: { 'content-type': 'application/json' } }),
    refusedStatus: 429,
    // The cached tokens are part of the input the vendor reports; the domain counts them apart.
    usage: { input: 20, output: 30, cacheRead: 100, cacheWrite: 0 },
  },
};

const COMPATIBLE_BASE = 'https://models.example.org/team';

function chatTurn(streaming: boolean, finish_reason: 'tool_calls' | 'length'): Response {
  const usage = { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 } };
  const fn = { id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } };
  const message = { role: 'assistant', content: 'Reading b.txt', reasoning_content: 'thinking' };
  if (!streaming) return Response.json({ choices: [{ message: { ...message, tool_calls: [fn] }, finish_reason }], usage });
  const chunks = [
    { choices: [{ index: 0, delta: { ...message, tool_calls: [{ ...fn, index: 0 }] }, finish_reason }] },
    { choices: [], usage },
  ];
  const data = chunks.map((chunk) => 'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-test', ...chunk }) + '\n\n').join('');
  return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

function recordingFor(provider: ProviderName): Recording {
  if (provider === 'anthropic' || provider === 'openai') return RECORDINGS[provider];
  switch (modelApi(provider)) {
    case 'Messages': return { ...RECORDINGS.anthropic, endpoint: COMPATIBLE_BASE + '/v1/messages' };
    case 'Responses': return { ...RECORDINGS.openai, endpoint: COMPATIBLE_BASE + '/responses' };
    case 'ChatCompletions': {
      const streaming = provider === 'qwen' || provider === 'chat-completions';
      return {
        ...RECORDINGS.openai, endpoint: isLocalSource(provider) ? `https://${provider}-10400.fwa-local.invalid/v1/chat/completions` : COMPATIBLE_BASE + '/chat/completions',
        turn: () => chatTurn(streaming, 'tool_calls'), cut: () => chatTurn(streaming, 'length'),
      };
    }
  }
}

function requestFor(provider: ProviderName): ModelRequest {
  const tool = branded(ToolName.parse, 'read_file');
  const usd = (value: number): MicroUsd => branded(MicroUsd.parse, value);
  return {
    model: {
      provider,
      ...(provider === 'anthropic' || provider === 'openai' ? {} : { baseUrl: isLocalSource(provider) ? 'http://127.0.0.1:10400/v1' : COMPATIBLE_BASE }),
      model: branded(ModelName.parse, provider === 'anthropic' ? 'claude-opus-5-5' : isLocalSource(provider) ? 'default_model' : 'gpt-test'),
      maxOutputTokens: branded(Count.parse, 8000),
      effort: 'medium',
      pricing: { inputPerMillion: usd(1), outputPerMillion: usd(1), cacheReadPerMillion: usd(1), cacheWritePerMillion: usd(1) },
    },
    purpose: 'Turn',
    tools: [{ name: tool, description: 'Read a file', input: { kind: 'Fields', fields: [{ name: 'path', shape: { kind: 'String' }, presence: 'Required', description: '' }] } }],
    system: 'You are a conformance test.',
    injected: [],
    items: [
      { kind: 'User', text: 'read a.txt', images: [] },
      {
        kind: 'Assistant',
        message: {
          parts: [{ kind: 'ToolUse', call: branded(CallId.parse, 'call_1'), name: 'read_file', args: textPayload('{"path":"a.txt"}'), invocation: { kind: 'Opaque', tool, args: textPayload('{"path":"a.txt"}') } }],
          stop: { kind: 'ToolUse' },
          usage: { input: branded(TokenCount.parse, 1), output: branded(TokenCount.parse, 1), cacheRead: branded(TokenCount.parse, 0), cacheWrite: branded(TokenCount.parse, 0) },
        },
      },
      { kind: 'ToolResults', results: [{ call: branded(CallId.parse, 'call_1'), status: 'Ok', content: textPayload('hello'), images: [] }] },
    ],
  };
}

interface Sent {
  readonly url: string;
  readonly key: string;
  readonly idempotency: string;
}

/** A context whose `fetch` replays `answer` and notes what was sent. */
function replaying(answer: () => Response): { readonly context: ModelCallContext; readonly sent: Sent[]; readonly deltas: string[]; readonly parsed: string[] } {
  const sent: Sent[] = [];
  const deltas: string[] = [];
  const parsed: string[] = [];
  const replay: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    sent.push({ url: request.url, key: request.headers.get('authorization') ?? request.headers.get('x-api-key') ?? '', idempotency: request.headers.get('idempotency-key') ?? '' });
    return Promise.resolve(answer());
  };
  const context: ModelCallContext = {
    idempotencyKey: branded(EffectId.parse, 'main#3:model'),
    signal: new AbortController().signal,
    fetch: replay,
    parseToolCall: (name: string, args: Payload): ToolInvocation => {
      parsed.push(`${name} ${text(args.bytes)}`);
      return { kind: 'Opaque', tool: branded(ToolName.parse, name), args };
    },
    onDelta: (delta) => deltas.push(delta),
    image: () => fail('the conformance requests name no image'),
  };
  return { context, sent, deltas, parsed };
}

/** `placeholderKey` is the key the adapter is built with: a stand-in the egress proxy replaces (E10). */
export function modelProviderConformanceCases(provider: ModelProvider, placeholderKey: string): readonly ConformanceCase[] {
  const { cases, add } = caseList();
  const recording = recordingFor(provider.name);
  const request = requestFor(provider.name);

  add(`ModelProvider (${provider.name}): a recorded turn gives its text as it streams, its tool call parsed at the boundary, its usage and its stop (9.3, 19.2)`, async () => {
    const replay = replaying(recording.turn);
    const result = await provider.call(request, replay.context);
    if (!result.ok) return fail(`the turn failed: ${JSON.stringify(result.error)}`);
    equal(replay.deltas.join(''), 'Reading b.txt', 'the streamed text');
    equal(replay.parsed, ['read_file {"path":"b.txt"}'], 'the tool call, given to the parser once');
    equal(result.value.stop, { kind: 'ToolUse' }, 'the stop');
    equal(result.value.usage, recording.usage, 'the usage');
    equal(result.value.parts.map((part) => part.kind), ['Reasoning', 'Text', 'ToolUse'], 'the parts');
    const said = result.value.parts.find((part) => part.kind === 'Text');
    equal(said?.kind === 'Text' ? said.text : '', 'Reading b.txt', 'the text kept');
  });

  add(`ModelProvider (${provider.name}): one request to the vendor, with the effect's id as its idempotency key and no real key (V13, E10)`, async () => {
    const replay = replaying(recording.turn);
    await provider.call(request, replay.context);
    equal(replay.sent.length, 1, 'one request');
    equal(replay.sent[0]?.url, recording.endpoint, 'the endpoint');
    equal(replay.sent[0]?.idempotency, 'main#3:model', 'the idempotency key');
    if (request.model.baseUrl) equal(replay.sent[0]?.key, '', 'only the proxy adds authentication');
    else check((replay.sent[0]?.key ?? '').includes(placeholderKey), 'the placeholder, which the egress proxy replaces');
  });

  add(`ModelProvider (${provider.name}): an error status is reported with its status, and not repeated`, async () => {
    const replay = replaying(recording.refused);
    const result = await provider.call(request, replay.context);
    equal(replay.sent.length, 1, 'the adapter does not repeat by itself');
    if (result.ok) return fail('an error status was taken as an answer');
    equal(result.error.kind === 'ProviderError' ? result.error.status : result.error.kind, recording.refusedStatus, 'the status');
  });

  add(`ModelProvider (${provider.name}): a tool call in a turn cut off at the output limit is never run`, async () => {
    const replay = replaying(recording.cut);
    const result = await provider.call(request, replay.context);
    if (!result.ok) return fail(`the turn failed: ${JSON.stringify(result.error)}`);
    equal(result.value.stop, { kind: 'MaxOutputTokens' }, 'the stop');
    const use = result.value.parts.find((part) => part.kind === 'ToolUse');
    equal(use?.kind === 'ToolUse' ? use.invocation.kind : 'none', 'Invalid', 'the tool call is marked invalid');
    equal(replay.parsed, [], 'its arguments are not even parsed');
  });

  add(`ModelProvider (${provider.name}): a request the egress proxy refuses is a 403, not a transient fault`, async () => {
    const replay = replaying(() => new Response());
    const denied: ModelCallContext = {
      ...replay.context,
      fetch: () => {
        const refusal = new Error(`no egress rule allows role "lead" to POST ${recording.endpoint}`);
        refusal.name = 'EgressDeniedError';
        return Promise.reject(refusal);
      },
    };
    const result = await provider.call(request, denied);
    if (result.ok) return fail('a refusal was taken as an answer');
    equal(result.error.kind === 'ProviderError' ? result.error.status : result.error.kind, 403, 'the status');
  });

  return cases;
}
