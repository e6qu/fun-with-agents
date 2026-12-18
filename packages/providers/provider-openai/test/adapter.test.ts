import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CallId, Count, EffectId, MicroUsd, ModelName, TokenCount, ToolName, hashBytes, textPayload, toBase64, utf8Decode } from '@fwa/core';
import type { ImageRef, ModelRequest, Payload, ToolInvocation } from '@fwa/core';
import { fields, string } from '@fwa/codec';
import { PLACEHOLDER_KEY, chatProvider, openaiProvider } from '../src/index.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}

const usd = (n: number) => must(MicroUsd.parse(n));
const count = (n: number) => must(TokenCount.parse(n));
const tool = must(ToolName.parse('read_file'));
const call = must(CallId.parse('call_1'));

const request: ModelRequest = {
  model: {
    provider: 'openai',
    model: must(ModelName.parse('gpt-test')),
    maxOutputTokens: must(Count.parse(8000)),
    effort: 'medium',
    pricing: { inputPerMillion: usd(1), outputPerMillion: usd(1), cacheReadPerMillion: usd(1), cacheWritePerMillion: usd(1) },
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
          { kind: 'Reasoning', provider: 'openai', content: textPayload('{"type":"reasoning","id":"rs_1","encrypted_content":"enc"}') },
          { kind: 'ToolUse', call, name: 'read_file', args: textPayload('{"path":"a.txt"}'), invocation: { kind: 'Opaque', tool, args: textPayload('{"path":"a.txt"}') } },
        ],
        stop: { kind: 'ToolUse' },
        usage: { input: count(1), output: count(1), cacheRead: count(0), cacheWrite: count(0) },
      },
    },
    { kind: 'ToolResults', results: [{ call, status: 'Ok', content: textPayload('hello'), images: [] }] },
    { kind: 'Note', text: 'be brief' },
  ],
};

const finished = {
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

function sse(events: readonly { readonly type: string }[]): Response {
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function replyWith(response: object): Response {
  return sse([
    { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } } as { type: string },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } } as { type: string },
    { type: 'response.content_part.added', sequence_number: 2, output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } } as { type: string },
    { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'Reading b.txt' } as { type: string },
    { type: 'response.completed', sequence_number: 4, response } as { type: string },
  ]);
}

interface Seen {
  url: string;
  headers: Headers;
  body: { [key: string]: unknown };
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
  const fakeFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(await req.text()) as { [key: string]: unknown } });
    return replyWith(finished);
  };
  const result = await openaiProvider().call(request, context(fakeFetch, deltas, parsed));

  assert.equal(seen.length, 1);
  const sent = seen[0]!;
  assert.equal(sent.url, 'https://api.openai.com/v1/responses');
  assert.equal(sent.headers.get('authorization'), `Bearer ${PLACEHOLDER_KEY}`, 'the adapter holds no real key');
  assert.equal(sent.headers.get('idempotency-key'), 'main#3:model');
  assert.equal(sent.body['model'], 'gpt-test');
  assert.equal(sent.body['store'], false, 'the event log is the only history');
  assert.equal(sent.body['instructions'], 'You are a test.');
  assert.deepEqual(sent.body['reasoning'], { effort: 'medium' });
  assert.deepEqual(sent.body['include'], ['reasoning.encrypted_content']);
  assert.deepEqual(sent.body['input'], [
    { role: 'user', content: 'read a.txt' },
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc' }, // its own reasoning; the other vendor's is dropped
    { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'hello' },
    { role: 'developer', content: 'be brief' },
  ]);

  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.error));
  assert.deepEqual(deltas, ['Reading b.txt']);
  assert.deepEqual(parsed, [['read_file', '{"path":"b.txt"}']]);
  assert.deepEqual(result.value.stop, { kind: 'ToolUse' });
  assert.deepEqual(result.value.usage, { input: 20, output: 30, cacheRead: 100, cacheWrite: 0 });
  assert.deepEqual(result.value.parts.map((part) => part.kind), ['Reasoning', 'Text', 'ToolUse']);
});

test('C1.3: what the SDK would read from the environment (organization, project, base address, log level) reaches no request', async () => {
  const set = { OPENAI_ORG_ID: 'org-from-env', OPENAI_PROJECT_ID: 'proj-from-env', OPENAI_BASE_URL: 'https://elsewhere.example/v1', OPENAI_LOG: 'debug' };
  const before = Object.fromEntries(Object.keys(set).map((name) => [name, process.env[name]]));
  Object.assign(process.env, set);
  const seen: Seen[] = [];
  const logged: unknown[] = [];
  const debug = console.debug;
  console.debug = (...args: unknown[]) => logged.push(args);
  try {
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(await req.text()) as { [key: string]: unknown } });
      return replyWith(finished);
    };
    await openaiProvider().call(request, context(fakeFetch, [], []));
  } finally {
    console.debug = debug;
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.equal(seen[0]!.url, 'https://api.openai.com/v1/responses');
  assert.equal(seen[0]!.headers.get('openai-organization'), null);
  assert.equal(seen[0]!.headers.get('openai-project'), null);
  assert.deepEqual(logged, [], 'the SDK logs nothing');
});

test('a provider error is reported as it is, with its status', async () => {
  let calls = 0;
  const failing: typeof fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ error: { message: 'Rate limit', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }), { status: 429, headers: { 'content-type': 'application/json' } });
  };
  const result = await openaiProvider().call(request, context(failing, [], []));
  assert.equal(calls, 1, 'the adapter does not retry by itself');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.kind === 'ProviderError' && result.error.status, 429);
});

test('a denial by the egress proxy is a decision: status 403, not a transient fault, and not sent again', async () => {
  class EgressDeniedError extends Error {
    override name = 'EgressDeniedError';
  }
  let calls = 0;
  const denying: typeof fetch = async () => {
    calls++;
    throw new EgressDeniedError('no egress rule allows role "lead" to POST https://api.openai.com/v1/responses');
  };
  const result = await openaiProvider().call(request, context(denying, [], []));
  assert.equal(calls, 1, 'the SDK does not repeat a denied request');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.kind === 'ProviderError' && result.error.status, 403);
});

test('a response cut off at the output limit: its tool call is never run', async () => {
  const cut = { ...finished, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };
  const parsed: [string, string][] = [];
  const fakeFetch: typeof fetch = async () =>
    sse([{ type: 'response.created', sequence_number: 0, response: { ...cut, status: 'in_progress', output: [] } } as { type: string }, { type: 'response.incomplete', sequence_number: 1, response: cut } as { type: string }]);
  const result = await openaiProvider().call(request, context(fakeFetch, [], parsed));
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.error));
  assert.deepEqual(result.value.stop, { kind: 'MaxOutputTokens' });
  const use = result.value.parts.find((part) => part.kind === 'ToolUse');
  assert.equal(use?.kind === 'ToolUse' && use.invocation.kind, 'Invalid');
  assert.deepEqual(parsed, []);
});

test('E10: when the egress proxy cannot complete a request, the failure says why, not only that the connection failed', async () => {
  class EgressTransportError extends Error {
    override name = 'EgressTransportError';
  }
  const failing: typeof fetch = async () => {
    throw new EgressTransportError('egress failed: the relay refused the call (401): the relay token is missing or wrong');
  };
  const result = await openaiProvider().call(request, context(failing, [], []));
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
  const lost = await openaiProvider().call(request, context(unreachable, [], []));
  assert.ok(!lost.ok && lost.error.kind === 'ProviderError' && lost.error.status === 0, JSON.stringify(lost));
  assert.match(lost.error.detail, /fetch failed: getaddrinfo ENOTFOUND/);
});

test('a tool call in a response that holds a refusal is never run, wherever the refusal is', async () => {
  const refused = {
    ...finished,
    output: [
      { type: 'function_call', id: 'fc_1', call_id: 'call_2', name: 'read_file', arguments: '{"path":"b.txt"}', status: 'completed' },
      { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I will not read that.' }] },
    ],
  };
  const parsed: [string, string][] = [];
  const fakeFetch: typeof fetch = async () =>
    sse([{ type: 'response.created', sequence_number: 0, response: { ...refused, status: 'in_progress', output: [] } } as { type: string }, { type: 'response.completed', sequence_number: 1, response: refused } as { type: string }]);
  const result = await openaiProvider().call(request, context(fakeFetch, [], parsed));
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.error));
  assert.deepEqual(result.value.stop, { kind: 'Refusal', detail: 'I will not read that.' });
  const use = result.value.parts.find((part) => part.kind === 'ToolUse');
  assert.equal(use?.kind === 'ToolUse' && use.invocation.kind === 'Invalid' && use.invocation.problem, 'the response was a refusal, so this call was not run');
  assert.deepEqual(parsed, [], 'its arguments are not even parsed');
});

test('a failed response is repeated only when its code says another try may succeed', async () => {
  const statusFor = async (code: string): Promise<number | false> => {
    const failed = { ...finished, status: 'failed', output: [], error: { code, message: 'it failed' } };
    const fakeFetch: typeof fetch = async () =>
      sse([{ type: 'response.created', sequence_number: 0, response: { ...failed, status: 'in_progress' } } as { type: string }, { type: 'response.failed', sequence_number: 1, response: failed } as { type: string }]);
    const result = await openaiProvider().call(request, context(fakeFetch, [], []));
    return !result.ok && result.error.kind === 'ProviderError' && result.error.status;
  };
  assert.equal(await statusFor('server_error'), 500);
  assert.equal(await statusFor('vector_store_timeout'), 504);
  assert.equal(await statusFor('rate_limit_exceeded'), 429);
  assert.equal(await statusFor('invalid_prompt'), 400);
  assert.equal(await statusFor('invalid_image'), 400);
});

test('F7: injected results are the last input, after the conversation', async () => {
  const seen: { [key: string]: unknown }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    seen.push(JSON.parse(await new Request(input, init).text()) as { [key: string]: unknown });
    return replyWith(finished);
  };
  const injected = [{ name: 'imports', content: textPayload('{"kind":"Complete","rows":[]}') }];
  await openaiProvider().call({ ...request, injected }, context(fakeFetch, [], []));
  await openaiProvider().call(request, context(fakeFetch, [], []));
  const withResults = seen[0]!['input'] as unknown[];
  const without = seen[1]!['input'] as unknown[];
  assert.deepEqual(withResults.slice(0, -1), without, 'the prefix is the conversation, unchanged');
  assert.deepEqual(withResults.at(-1), { role: 'user', content: '<data label="Facts: imports">\n{"kind":"Complete","rows":[]}\n</data>' });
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

test('PJ3: images go as input_image data URLs, in the user message and in the output of the call that showed them', async () => {
  const seen: Seen[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(await req.text()) as { [key: string]: unknown } });
    return replyWith(finished);
  };
  const result = await openaiProvider().call(withImages, { ...context(fakeFetch, [], []), image: bytesOf });
  assert.ok(result.ok);
  const input = seen[0]!.body['input'] as { readonly type?: string }[];
  assert.deepEqual(input[0], {
    role: 'user',
    content: [
      { type: 'input_image', detail: 'auto', image_url: `data:image/png;base64,${toBase64(pngBytes)}` },
      { type: 'input_text', text: 'read a.txt' },
    ],
  });
  const output = input.find((item) => item.type === 'function_call_output');
  assert.deepEqual(output, {
    type: 'function_call_output',
    call_id: 'call_1',
    output: [
      { type: 'input_text', text: 'hello' },
      { type: 'input_image', detail: 'auto', image_url: `data:image/jpeg;base64,${toBase64(jpegBytes)}` },
    ],
  });
});

test('E9: tokens written to the cache are counted as cache writes, apart from plain input; a usage whose parts exceed its input is unparseable', async () => {
  const usageOf = async (details: object): Promise<Awaited<ReturnType<ReturnType<typeof openaiProvider>['call']>>> => {
    const answered = { ...finished, usage: { ...finished.usage, input_tokens: 120, input_tokens_details: details } };
    return openaiProvider().call(request, context(async () => replyWith(answered), [], []));
  };
  const written = await usageOf({ cached_tokens: 50, cache_write_tokens: 40 });
  assert.ok(written.ok, written.ok ? '' : JSON.stringify(written.error));
  assert.deepEqual(written.value.usage, { input: 30, output: 30, cacheRead: 50, cacheWrite: 40 });
  // A usage that does not say what was written wrote nothing.
  const unsaid = await usageOf({ cached_tokens: 50 });
  assert.ok(unsaid.ok, unsaid.ok ? '' : JSON.stringify(unsaid.error));
  assert.deepEqual(unsaid.value.usage, { input: 70, output: 30, cacheRead: 50, cacheWrite: 0 });
  const over = await usageOf({ cached_tokens: 100, cache_write_tokens: 40 });
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.error.kind, 'ResponseUnparseable');
});

test('P6: what the SDK hands back is read as the vendor\'s JSON; a malformed field is an unparseable response, never a throw', async () => {
  const [reasoning, message, call] = finished.output;
  const cases: readonly (readonly [string, object])[] = [
    ['$.usage.input_tokens_details', { ...finished, usage: { input_tokens: 120, output_tokens: 30 } }],
    ['$.usage.output_tokens', { ...finished, usage: { ...finished.usage, output_tokens: undefined } }],
    ['$.usage.input_tokens', { ...finished, usage: { ...finished.usage, input_tokens: 'NaN' } }],
    ['$.output[].arguments', { ...finished, output: [reasoning, message, { ...call, arguments: undefined }] }],
  ];
  for (const [path, answered] of cases) {
    const result = await openaiProvider().call(request, context(async () => replyWith(answered), [], []));
    assert.equal(result.ok, false, path);
    if (!result.ok) assert.deepEqual([result.error.kind, result.error.kind === 'ResponseUnparseable' && result.error.path], ['ResponseUnparseable', path]);
  }
});

test('a Responses proxy gets its configured prefix and cannot see direct OpenAI reasoning', async () => {
  const model = { ...request.model, provider: 'responses' as const, baseUrl: 'https://proxy.example.org/team/v1' };
  const sent: Request[] = [];
  const result = await openaiProvider('responses').call({ ...request, model }, context(async (input, init) => {
    sent.push(new Request(input, init));
    return replyWith({ ...finished, usage: { input_tokens: 120, output_tokens: 30 } });
  }, [], []));
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(sent[0]?.url, model.baseUrl + '/responses');
  assert.doesNotMatch(await sent[0]!.text(), /encrypted_content|rs_1/);
  assert.equal(result.value.parts[0]?.kind, 'Reasoning');
});

const usage = { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 10 } };
const fn = { type: 'function', id: 'tool_1', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } };
const signed = { ...fn, extra_content: { google: { thought_signature: 'opaque-signature' } } };
const assistant = { role: 'assistant', content: 'Reading', tool_calls: [signed] };
const answer = { choices: [{ finish_reason: 'tool_calls', message: assistant }], usage };

function chatNetwork(seen: Seen[], answer: () => Response): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    seen.push({ url: req.url, body: JSON.parse(await req.text()), headers: req.headers });
    return answer();
  };
}

test('Bedrock, Vertex AI and Azure use Chat Completions with bounded output, usage, replay and tool results', async () => {
  for (const [provider, baseUrl, id] of [
    ['bedrock', 'https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1', 'openai.gpt-oss-120b-1:0'],
    ['vertex', 'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/demo/locations/us-central1/endpoints/openapi', 'google/gemini-2.5-flash'],
    ['azure', 'https://my-resource.services.ai.azure.com/openai/v1', 'team-deployment'],
  ] as const) {
    const model = { ...request.model, model: must(ModelName.parse(id)), provider, baseUrl };
    const seen: Seen[] = [];
    const deltas: string[] = [];
    const parsed: [string, string][] = [];
    const invoke = context(chatNetwork(seen, () => Response.json(answer)), deltas, parsed);
    const adapter = chatProvider(provider);
    const result = await adapter.call({ ...request, model }, invoke);
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(seen[0]?.url, baseUrl + '/chat/completions');
    assert.equal(seen[0]?.body['model'], id);
    assert.equal(seen[0]?.headers.get('idempotency-key'), invoke.idempotencyKey);
    assert.equal(seen[0]?.body[provider === 'vertex' ? 'max_tokens' : 'max_completion_tokens'], 8000);
    assert.match(JSON.stringify(seen[0]?.body['messages']), /"role":"tool","tool_call_id":"call_1"/);
    assert.doesNotMatch(JSON.stringify(seen[0]?.body), /rs_1|sig-1/);
    assert.deepEqual(result.value.usage, { input: 110, output: 30, cacheRead: 10, cacheWrite: 0 });
    assert.equal(result.value.stop.kind, 'ToolUse');
    assert.deepEqual(parsed, [['read_file', '{"path":"b.txt"}']]);
    assert.deepEqual(deltas, ['Reading']);
    await adapter.call({ ...request, model, items: [{ kind: 'Assistant', message: result.value }] }, invoke);
    assert.match(JSON.stringify(seen[1]?.body), /opaque-signature/);
  }
});

function chatSse(): Response {
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: 'One', reasoning_content: 'first' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: ' two', reasoning_content: ' second' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ ...fn, index: 0, function: { name: 'read_file', arguments: '{"path":' } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"b.txt"}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage },
  ];
  const data = chunks.map((chunk) => 'data: ' + JSON.stringify({ id: 'chatcmpl-demo', object: 'chat.completion.chunk', created: 1, model: 'test', ...chunk }) + '\n\n').join('');
  return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

test('Qwen and compatible proxies stream text and assemble split tool calls, reasoning and final usage', async () => {
  for (const [provider, baseUrl] of [
    ['qwen', 'https://demo.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'],
    ['chat-completions', 'https://proxy.example.net/team/v1'],
  ] as const) {
    const model = { ...request.model, provider, baseUrl };
    const seen: Seen[] = [];
    const deltas: string[] = [];
    const parsed: [string, string][] = [];
    const invoke = context(chatNetwork(seen, chatSse), deltas, parsed);
    const adapter = chatProvider(provider);
    const result = await adapter.call({ ...request, model }, invoke);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(deltas, ['One', ' two']);
    assert.equal(seen[0]?.url, baseUrl + '/chat/completions');
    assert.equal(seen[0]?.body['stream'], true);
    assert.deepEqual(seen[0]?.body['stream_options'], { include_usage: true });
    assert.equal(seen[0]?.body['max_tokens'], 8000);
    assert.deepEqual(parsed, [['read_file', '{"path":"b.txt"}']]);
    assert.deepEqual(result.value.usage, { input: 110, output: 30, cacheRead: 10, cacheWrite: 0 });
    const items = [{ kind: 'Assistant' as const, message: result.value }];
    await adapter.call({ ...request, model, items }, invoke);
    assert.match(JSON.stringify(seen[1]?.body), /first second/);
    await adapter.call({ ...request, model: { ...model, baseUrl: 'https://other.example.net' }, items }, invoke);
    assert.doesNotMatch(JSON.stringify(seen[2]?.body), /first second/);
  }
});

test('Chat Completions never runs a truncated or refused tool call or accepts missing usage', async () => {
  const model = { ...request.model, provider: 'azure' as const, baseUrl: 'https://demo.openai.azure.com/openai/v1' };
  const parsed: [string, string][] = [];
  const adapter = chatProvider('azure');
  for (const finish_reason of ['length', 'content_filter']) {
    const invoke = context(chatNetwork([], () => Response.json({ choices: [{ finish_reason, message: assistant }], usage })), [], parsed);
    const result = await adapter.call({ ...request, model }, invoke);
    assert.ok(result.ok);
    assert.equal(result.value.stop.kind, finish_reason === 'length' ? 'MaxOutputTokens' : 'Refusal');
    assert.ok(result.value.parts.some((part) => part.kind === 'ToolUse' && part.invocation.kind === 'Invalid'));
  }
  for (const malformed of [
    { choices: answer.choices }, { ...answer, usage: { ...usage, prompt_tokens: -1 } }, { choices: [], usage },
    { choices: [{ finish_reason: 'tool_calls', message: { ...assistant, role: 'user' } }], usage },
    { choices: [{ finish_reason: 'tool_calls', message: { ...assistant, refusal: true } }], usage },
  ]) {
    const result = await adapter.call({ ...request, model }, context(chatNetwork([], () => Response.json(malformed)), [], parsed));
    assert.ok(!result.ok && result.error.kind === 'ResponseUnparseable');
  }
  assert.deepEqual(parsed, []);
});

test('an empty refusal block neither enables a tool nor cancels a previous refusal', async () => {
  for (const reasons of [[''], ['declined', '']]) {
    const content = reasons.map((refusal) => ({ type: 'refusal', refusal }));
    const response = { ...finished, output: [finished.output[2], { ...finished.output[1], content }] };
    const parsed: [string, string][] = [];
    const result = await openaiProvider().call(request, context(async () => replyWith(response), [], parsed));
    assert.deepEqual(parsed, []);
    assert.ok(result.ok);
    assert.deepEqual(result.value.stop, { kind: 'Refusal', detail: reasons[0] || 'refused' });
  }
});

test('a completed envelope cannot authorize an unfinished call or conceal an error', async () => {
  const [, message, call] = finished.output;
  for (const fields of [
    { output: [message, { ...call, status: 'in_progress' }] },
    { output: [call, { ...message, status: 'incomplete' }] },
    { output: [call, { ...message, role: 'user' }] },
    { incomplete_details: { reason: 'max_output_tokens' } },
    { error: { code: 'server_error', message: 'failed' } },
  ]) {
    const parsed: [string, string][] = [];
    const result = await openaiProvider().call(request, context(async () => replyWith({ ...finished, ...fields }), [], parsed));
    assert.deepEqual(parsed, []);
    assert.equal(!result.ok && result.error.kind, 'ResponseUnparseable', JSON.stringify({ fields, result }));
  }
});
