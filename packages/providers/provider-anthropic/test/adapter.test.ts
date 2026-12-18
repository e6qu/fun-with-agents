import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CallId, Count, EffectId, MicroUsd, ModelName, TokenCount, ToolName, hashBytes, textPayload, toBase64, utf8Decode } from '@fwa/core';
import type { ImageRef, ModelRequest, Payload, ToolInvocation } from '@fwa/core';
import { fields, string } from '@fwa/codec';
import { PLACEHOLDER_KEY, anthropicProvider } from '../src/index.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}

const usd = (n: number) => must(MicroUsd.parse(n));
const tool = must(ToolName.parse('read_file'));

const request: ModelRequest = {
  model: {
    provider: 'anthropic',
    model: must(ModelName.parse('claude-opus-5-5')),
    maxOutputTokens: must(Count.parse(16000)),
    effort: 'high',
    pricing: { inputPerMillion: usd(4_000_000), outputPerMillion: usd(20_000_000), cacheReadPerMillion: usd(200_000), cacheWritePerMillion: usd(5_000_000) },
  },
  purpose: 'Turn',
  tools: [{ name: tool, description: 'Read a file', input: fields<{ readonly path: string }>({ path: string }).shape }],
  system: 'You are a test.',
  injected: [],
  items: [
    { kind: 'User', text: 'read a.txt', images: [] },
    {
      kind: 'Assistant',
      message: {
        parts: [
          { kind: 'Reasoning', provider: 'anthropic', content: textPayload('{"type":"thinking","thinking":"","signature":"sig-1"}') },
          { kind: 'Reasoning', provider: 'openai', content: textPayload('{"type":"reasoning","id":"rs_1","encrypted_content":"x"}') },
          { kind: 'ToolUse', call: must(callId('toolu_1')), name: 'read_file', args: textPayload('{"path":"a.txt"}'), invocation: { kind: 'Opaque', tool, args: textPayload('{"path":"a.txt"}') } },
        ],
        stop: { kind: 'ToolUse' },
        usage: { input: count(1), output: count(1), cacheRead: count(0), cacheWrite: count(0) },
      },
    },
    { kind: 'ToolResults', results: [{ call: must(callId('toolu_1')), status: 'Ok', content: textPayload('hello'), images: [] }] },
    { kind: 'Note', text: 'be brief' },
  ],
};

function callId(text: string) {
  return CallId.parse(text);
}
function count(n: number) {
  return must(TokenCount.parse(n));
}

function sse(events: readonly { readonly type: string }[]): Response {
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const reply = [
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

interface Seen {
  url: string;
  headers: Headers;
  body: { [key: string]: unknown };
}

function fakeFetch(response: () => Response, seen: Seen[]): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(await req.text()) as { [key: string]: unknown } });
    return response();
  };
}

function context(fetchFn: typeof fetch, deltas: string[], parsed: [string, string][]) {
  return {
    idempotencyKey: must(EffectId.parse('main#3:model')),
    signal: new AbortController().signal,
    fetch: fetchFn,
    parseToolCall: (name: string, args: Payload): ToolInvocation => {
      const decoded = utf8Decode(args.bytes);
      parsed.push([name, decoded.kind === 'Text' ? decoded.text : '']);
      return { kind: 'Opaque', tool, args };
    },
    onDelta: (text: string) => deltas.push(text),
    image: (image: ImageRef): Uint8Array => {
      throw new Error(`this test sends no image, and was asked for ${image.hash}`);
    },
  };
}

test('V13: the SDK takes an injected fetch and a placeholder key; the request goes nowhere else', async () => {
  const seen: Seen[] = [];
  const deltas: string[] = [];
  const parsed: [string, string][] = [];
  const result = await anthropicProvider().call(request, context(fakeFetch(() => sse(reply), seen), deltas, parsed));

  assert.equal(seen.length, 1);
  const sent = seen[0]!;
  assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent.headers.get('authorization'), `Bearer ${PLACEHOLDER_KEY}`, 'the adapter holds no real key');
  assert.equal(sent.headers.get('idempotency-key'), 'main#3:model');

  assert.equal(sent.body['model'], 'claude-opus-5-5');
  assert.equal(sent.body['max_tokens'], 16000);
  assert.equal(sent.body['stream'], true);
  assert.deepEqual(sent.body['thinking'], { type: 'adaptive' });
  assert.deepEqual(sent.body['output_config'], { effort: 'high' });
  assert.deepEqual(sent.body['system'], [{ type: 'text', text: 'You are a test.', cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(sent.body['tools'], [
    { name: 'read_file', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }, eager_input_streaming: true },
  ]);
  assert.deepEqual(sent.body['messages'], [
    { role: 'user', content: [{ type: 'text', text: 'read a.txt' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '', signature: 'sig-1' }, // its own reasoning, unchanged; the other vendor's is dropped
        { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hello', is_error: false }] },
    { role: 'user', content: [{ type: 'text', text: '<system-note>\nbe brief\n</system-note>' }] },
  ]);

  assert.ok(result.ok);
  assert.deepEqual(deltas, ['Reading ', 'b.txt']);
  assert.deepEqual(parsed, [['read_file', '{"path":"b.txt"}']]);
  assert.deepEqual(result.value.stop, { kind: 'ToolUse' });
  assert.deepEqual(result.value.usage, { input: 12, output: 30, cacheRead: 100, cacheWrite: 7 });
  assert.deepEqual(result.value.parts.map((part) => part.kind), ['Reasoning', 'Text', 'ToolUse']);
});

test('a provider error is reported as it is, with its status', async () => {
  const seen: Seen[] = [];
  const overloaded = (): Response => new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), { status: 529, headers: { 'content-type': 'application/json' } });
  const result = await anthropicProvider().call(request, context(fakeFetch(overloaded, seen), [], []));
  assert.equal(seen.length, 1, 'the adapter does not retry by itself');
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.kind, 'ProviderError');
    assert.equal(result.error.kind === 'ProviderError' && result.error.status, 529);
  }
});

test('a tool call in a response cut off at the output limit is never run', async () => {
  const cut = reply.map((event) => (event.type === 'message_delta' ? { ...event, delta: { stop_reason: 'max_tokens', stop_sequence: null } } : event));
  const parsed: [string, string][] = [];
  const result = await anthropicProvider().call(request, context(fakeFetch(() => sse(cut), []), [], parsed));
  assert.ok(result.ok);
  assert.deepEqual(result.value.stop, { kind: 'MaxOutputTokens' });
  const use = result.value.parts.find((part) => part.kind === 'ToolUse');
  assert.equal(use?.kind === 'ToolUse' && use.invocation.kind, 'Invalid');
  assert.deepEqual(parsed, [], 'its arguments are not even parsed');
});

test('a denial by the egress proxy is a decision: status 403, not a transient fault', async () => {
  class EgressDeniedError extends Error {
    override name = 'EgressDeniedError';
  }
  const denying: typeof fetch = async () => {
    throw new EgressDeniedError('no egress rule allows role "lead" to POST https://api.anthropic.com/v1/messages');
  };
  const result = await anthropicProvider().call(request, context(denying, [], []));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.kind === 'ProviderError' && result.error.status, 403);
});

test('E10: when the egress proxy cannot complete a request, the failure says why, not only that the connection failed', async () => {
  class EgressTransportError extends Error {
    override name = 'EgressTransportError';
  }
  const failing: typeof fetch = async () => {
    throw new EgressTransportError('egress failed: the relay refused the call (401): the relay token is missing or wrong');
  };
  const result = await anthropicProvider().call(request, context(failing, [], []));
  assert.deepEqual(result.ok ? result : result.error, {
    kind: 'ProviderError',
    status: 0,
    detail: 'egress failed: the relay refused the call (401): the relay token is missing or wrong',
    retried: 0,
  });

  // Any other error without a status keeps its causes' messages.
  const unreachable: typeof fetch = async () => {
    throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND') });
  };
  const lost = await anthropicProvider().call(request, context(unreachable, [], []));
  assert.ok(!lost.ok && lost.error.kind === 'ProviderError' && lost.error.status === 0, JSON.stringify(lost));
  assert.match(lost.error.detail, /fetch failed: getaddrinfo ENOTFOUND/);
});

test('F7: injected results follow the conversation, and the cache breakpoint is set before them', async () => {
  const seen: Seen[] = [];
  const injected = [{ name: 'imports', content: textPayload('{"kind":"Complete","rows":[]}') }];
  await anthropicProvider().call({ ...request, injected }, context(fakeFetch(() => sse(reply), seen), [], []));
  const body = seen[0]!.body;
  assert.equal(body['cache_control'], undefined, 'the automatic breakpoint would land on what changes every request');
  const messages = body['messages'] as { role: string; content: { type: string; text?: string; cache_control?: unknown }[] }[];
  const last = messages.at(-1)!;
  assert.deepEqual(last, { role: 'user', content: [{ type: 'text', text: '<data label="Facts: imports">\n{"kind":"Complete","rows":[]}\n</data>' }] });
  const before = messages.at(-2)!;
  assert.deepEqual(before.content.at(-1)!.cache_control, { type: 'ephemeral' }, 'the conversation before them is what is cached');
  assert.equal(messages.flatMap((message) => message.content).filter((block) => block.cache_control !== undefined).length, 1);

  // Without injected results the automatic breakpoint follows the conversation.
  const plain: Seen[] = [];
  await anthropicProvider().call(request, context(fakeFetch(() => sse(reply), plain), [], []));
  assert.deepEqual(plain[0]!.body['cache_control'], { type: 'ephemeral' });
});

/** Two images the log names by hash; the context hands the adapter their bytes (PJ3). */
const pngBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
const jpegBytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 4, 5);
const png: ImageRef = { mediaType: 'image/png', hash: hashBytes(pngBytes), size: pngBytes.length };
const jpeg: ImageRef = { mediaType: 'image/jpeg', hash: hashBytes(jpegBytes), size: jpegBytes.length };
const withImages: ModelRequest = {
  ...request,
  items: request.items.map((item) =>
    item.kind === 'User' ? { ...item, images: [png] } : item.kind === 'ToolResults' ? { ...item, results: [{ ...item.results[0], images: [jpeg] }] } : item,
  ),
};
const bytesOf = (image: ImageRef): Uint8Array => {
  if (image.hash === png.hash) return pngBytes;
  if (image.hash === jpeg.hash) return jpegBytes;
  throw new Error(`no image ${image.hash}`);
};

test('PJ3: images go as base64 image blocks, before the user\'s text and inside the tool result that showed them', async () => {
  const seen: Seen[] = [];
  const result = await anthropicProvider().call(withImages, { ...context(fakeFetch(() => sse(reply), seen), [], []), image: bytesOf });
  assert.ok(result.ok);
  const messages = seen[0]!.body['messages'] as unknown[];
  assert.deepEqual(messages[0], {
    role: 'user',
    content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: toBase64(pngBytes) } },
      { type: 'text', text: 'read a.txt' },
    ],
  });
  assert.deepEqual(messages[2], {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: [{ type: 'text', text: 'hello' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: toBase64(jpegBytes) } }],
        is_error: false,
      },
    ],
  });
});

test('P6: what the SDK hands back is read as the vendor\'s JSON; a malformed field is an unparseable response, never a throw', async () => {
  const start = (usage: unknown) => ({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage } });
  const usage = { input_tokens: 1, output_tokens: 0 };
  const stop = (reason: string, usage: unknown) => [{ type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage }, { type: 'message_stop' }];
  const cases: readonly (readonly [string, readonly { readonly type: string; readonly [field: string]: unknown }[]])[] = [
    ['$.stop_reason', [start(usage), ...stop('later', { output_tokens: 1 })]],
    ['$.usage.output_tokens', [start(usage), ...stop('end_turn', { output_tokens: -1e308 })]],
    ['$.usage.input_tokens', [start({ input_tokens: '1', output_tokens: 0 }), ...stop('end_turn', { output_tokens: 1 })]],
    [
      '$.content[].input',
      [
        start(usage),
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_2', name: 'read_file', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{x' } },
        ...stop('max_tokens', { output_tokens: 1 }),
      ],
    ],
  ];
  for (const [path, events] of cases) {
    const result = await anthropicProvider().call(request, context(fakeFetch(() => sse(events), []), [], []));
    assert.equal(result.ok, false, path);
    if (!result.ok) assert.deepEqual([result.error.kind, result.error.kind === 'ResponseUnparseable' && result.error.path], ['ResponseUnparseable', path]);
  }
});

test('Messages-compatible providers use their own paths and never send Claude-only options or foreign thinking', async () => {
  for (const [provider, origin] of [
    ['kimi', 'https://api.kimi.ai/coding'],
    ['glm', 'https://api.z.ai/api/anthropic'],
    ['minimax', 'https://api.minimax.io/anthropic'],
    ['messages', 'https://proxy.example.net/tenant/claude'],
  ] as const) {
    const model = { ...request.model, provider, ...(provider === 'messages' ? { baseUrl: origin } : {}) };
    const seen: Seen[] = [];
    const result = await anthropicProvider(provider).call({ ...request, model }, context(fakeFetch(() => sse(reply), seen), [], []));
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.value.stop.kind, 'ToolUse');
    assert.equal(seen[0]?.url, origin + '/v1/messages');
    const sent = JSON.stringify(seen[0]?.body);
    assert.doesNotMatch(sent, /sig-1|eager_input_streaming|cache_control|output_config|"thinking"/);
    const replay = { ...request, model, items: [{ kind: 'Assistant' as const, message: result.value }] };
    await anthropicProvider(provider).call(replay, context(fakeFetch(() => sse(reply), seen), [], []));
    assert.match(JSON.stringify(seen[1]?.body), /sig-2/);
    if (provider === 'messages') {
      await anthropicProvider(provider).call({ ...replay, model: { ...model, baseUrl: 'https://other.example.net' } }, context(fakeFetch(() => sse(reply), seen), [], []));
      assert.doesNotMatch(JSON.stringify(seen[2]?.body), /sig-2/);
    }
  }
});

test('Messages checks the sender and requires the tool use stop reason to agree with the content', async () => {
  for (const events of [
    reply.map((event) => event.message ? { ...event, message: { ...event.message, role: 'user' } } : event),
    reply.map((event) => event.type === 'message_delta' ? { ...event, delta: { stop_reason: 'end_turn', stop_sequence: null } } : event),
    reply.filter((event) => event.index !== 2),
    reply.filter((event) => event.delta?.type !== 'input_json_delta').map((event) =>
      event.content_block?.type === 'tool_use' ? { ...event, content_block: { ...event.content_block, input: null } } : event),
  ]) {
    const parsed: [string, string][] = [];
    const result = await anthropicProvider().call(request, context(fakeFetch(() => sse(events), []), [], parsed));
    assert.deepEqual(parsed, []);
    assert.equal(!result.ok && result.error.kind, 'ResponseUnparseable');
  }
});
