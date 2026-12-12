// The edge of `fwa egress serve` (29.4, I5): another agent's model calls, in
// the vendors' own wire formats, through the real proxy to a fake vendor. What
// is checked: the token, the routes, the key attached upstream and never
// returned, the response streamed back, what each call cost read from the
// body (streamed or not), the bound charged when it cannot be, the proxy's
// rules, scanning and budgets applied to every call, and what the host is told
// of each call for its signals.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Count, EffectId, HookName, none, some } from '@fwa/core';
import type { EffectId as EffectIdType, EgressRecord, ModelPricing } from '@fwa/core';
import { createEgressProxy, edgeHandler, edgeSpendBound, UsageMeter } from '../src/index.ts';
import type { EdgeLedger, EdgeObserver, EdgeOptions, EdgeSpendSource, EgressGate, EgressUsageSnapshot, MissingOutputLimit, RoleOutputLimits, TransportRequest } from '../src/index.ts';
import { budget, CODER, REVIEWER, fakeTransport, githubBinding, GITHUB_TOKEN, host, microUsd, MODEL, MODEL_KEY, NO_USAGE, noMint, parameters, rule, secrets, serialise } from './support.ts';
import type { Reply } from './support.ts';

const TOKEN = 'edge-token-0123456789-abcdefghijklmnop';
const BASE = 'http://127.0.0.1:8787';

const PRICING: ModelPricing = { inputPerMillion: microUsd(3_000_000), outputPerMillion: microUsd(15_000_000), cacheReadPerMillion: microUsd(300_000), cacheWritePerMillion: microUsd(3_750_000) };

/** The two vendors, at their real hosts, each with the key bound as its API reads it. */
function vendorParameters(spend = 1_000_000): ReturnType<typeof parameters> {
  return parameters({
    rules: [rule('anthropic', 'api.anthropic.com', ['POST'], '/v1/messages'), rule('openai', 'api.openai.com', ['POST'], '/v1/responses')],
    bindings: [
      githubBinding,
      { secret: MODEL, hosts: [host('api.anthropic.com')], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'x-api-key', prefix: '' }, roles: [CODER] },
      { secret: MODEL, hosts: [host('api.openai.com')], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: [CODER] },
    ],
    budgets: { perSession: budget(1000, 10_000_000, 1_000_000), perRole: [{ role: CODER, budget: budget(1000, 10_000_000, spend) }, { role: REVIEWER, budget: budget(1000, 10_000_000, spend) }] },
  });
}

const REFUSE: MissingOutputLimit = { kind: 'Refuse' };

function insert(tokens: number): MissingOutputLimit {
  const count = Count.parse(tokens);
  if (!count.ok) throw new Error('not a count');
  return { kind: 'Insert', tokens: count.value };
}

/** A call without an output limit is refused on both routes, as the proxy did before the setting existed. */
const REFUSE_BOTH: RoleOutputLimits = { role: CODER, anthropic: REFUSE, openai: REFUSE };

interface Edge {
  readonly handler: (request: Request) => Promise<Response>;
  readonly sent: TransportRequest[];
  readonly usage: () => EgressUsageSnapshot;
  readonly entries: { readonly kind: string; readonly call: EffectIdType; readonly detail: unknown }[];
  /** What the host was told, in order: each as its kind, then what it was told with. */
  readonly observed: (readonly unknown[])[];
}

async function edge(
  respond: (request: TransportRequest) => Reply,
  options: { readonly spend?: number; readonly gate?: EgressGate; readonly initial?: EgressUsageSnapshot; readonly outputLimits?: RoleOutputLimits } = {},
): Promise<Edge> {
  const fake = fakeTransport(respond);
  const proxy = createEgressProxy({ parameters: vendorParameters(options.spend), secrets, transport: fake.transport, mint: noMint, initialUsage: options.initial ?? NO_USAGE, handedOut: [] });
  const entries: Edge['entries'] = [];
  const ledger: EdgeLedger = {
    call: (call, model, bound, limit) => {
      entries.push({ kind: 'Call', call, detail: { model, bound } });
      if (limit.kind === 'Insert') entries.push({ kind: 'Inserted', call, detail: { field: limit.field, tokens: limit.tokens } });
    },
    sending: (call, record) => entries.push({ kind: 'Sending', call, detail: record }),
    record: (call, record) => entries.push({ kind: 'Record', call, detail: record }),
    spent: (call, amount, source: EdgeSpendSource) => entries.push({ kind: 'Spent', call, detail: { amount, source } }),
  };
  const observed: Edge['observed'] = [];
  const observe: EdgeObserver = {
    now: () => 0,
    refused: (status, why, traceparent) => observed.push(['Refused', status, why, traceparent]),
    call: (id, provider, model, traceparent) => {
      observed.push(['Call', id, provider, model, traceparent]);
      return {
        record: (record) => observed.push(['Record', id, record.disposition.kind]),
        spent: (amount, source) => observed.push(['Spent', id, amount, source.kind]),
      };
    },
  };
  let made = 0;
  const handlerOptions: EdgeOptions = {
    proxy,
    role: CODER,
    outputLimits: options.outputLimits ?? REFUSE_BOTH,
    gate: options.gate ?? (async () => ({ kind: 'Passed', after: async () => undefined })),
    prices: (provider, model) => ((provider === 'anthropic' && model === 'claude-test') || (provider === 'openai' && model === 'gpt-test') ? some(PRICING) : none),
    ledger,
    nextCall: () => {
      made += 1;
      const id = EffectId.parse(`edge-test-${made}`);
      if (!id.ok) throw new Error('not an effect id');
      return id.value;
    },
    stopped: () => none,
    token: TOKEN,
    maxRequestBytes: 10_000,
    maxConcurrent: 2,
    observe,
  };
  return { handler: await edgeHandler(handlerOptions), sent: fake.sent, usage: proxy.usage, entries, observed };
}

function call(path: string, body: unknown, headers: { readonly [name: string]: string } = { 'x-api-key': TOKEN }): Request {
  return new Request(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...headers }, body: JSON.stringify(body) });
}

function sse(events: readonly object[]): string[] {
  return events.map((event) => `event: ${'type' in event ? String(event.type) : 'x'}\ndata: ${JSON.stringify(event)}\n\n`);
}

const ANTHROPIC_STREAM = sse([
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1000, cache_read_input_tokens: 200, cache_creation_input_tokens: 0, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 500 } },
  { type: 'message_stop' },
]);

/** The message of an error in either vendor's shape. */
function messageOf(answer: unknown): string {
  if (typeof answer !== 'object' || answer === null || !('error' in answer)) return '';
  const error = answer.error;
  return typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : '';
}

function spentOf(entries: Edge['entries']): unknown[] {
  return entries.filter((entry) => entry.kind === 'Spent').map((entry) => entry.detail);
}

test('29.4, I5: a streamed Anthropic call goes out with the role\'s key in place of the token, comes back as it streams, and is charged what its events say it used', async () => {
  const e = await edge(() => ({ status: 200, headers: [{ name: 'content-type', value: 'text/event-stream' }], body: ANTHROPIC_STREAM }));
  const response = await e.handler(call('/anthropic/v1/messages', { model: 'claude-test', max_tokens: 1024, stream: true, messages: [{ role: 'user', content: 'hi' }] }));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), ANTHROPIC_STREAM.join(''));

  assert.equal(e.sent.length, 1);
  const sent = e.sent[0];
  assert.ok(sent !== undefined);
  assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
  // The key is attached upstream; the token the client presented is not forwarded.
  assert.deepEqual(sent.headers.filter((one) => one.name.toLowerCase() === 'x-api-key'), [{ name: 'x-api-key', value: MODEL_KEY }]);
  assert.ok(!serialise(sent.headers).includes(TOKEN));
  assert.ok(sent.headers.some((one) => one.name === 'anthropic-version'));

  // 1000 input, 200 read from the cache, 500 out: (1000*3 + 200*0.3 + 500*15) micro-dollars per million tokens' price.
  const expected = Math.ceil((1000 * 3_000_000 + 200 * 300_000 + 500 * 15_000_000) / 1_000_000);
  assert.deepEqual(spentOf(e.entries), [{ amount: expected, source: { kind: 'Reported', tokens: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 0 } } }]);
  assert.equal(e.usage().perRole.find((entry) => entry.role === CODER)?.usage.spend, expected);
  assert.deepEqual(e.entries.map((entry) => entry.kind), ['Call', 'Sending', 'Record', 'Spent']);
});

test('29.4: an OpenAI call that is not streamed is charged from its usage, with the cached input priced as such, and the key is never returned', async () => {
  const body = { id: 'resp_1', object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: `the key was ${MODEL_KEY}` }] }], usage: { input_tokens: 300, input_tokens_details: { cached_tokens: 100 }, output_tokens: 40 } };
  const e = await edge(() => ({ status: 200, headers: [{ name: 'content-type', value: 'application/json' }], body: JSON.stringify(body) }));
  const response = await e.handler(call('/openai/v1/responses', { model: 'gpt-test', max_output_tokens: 100, input: 'hi' }, { authorization: `Bearer ${TOKEN}` }));
  assert.equal(response.status, 200);
  const returned = await response.text();
  // The vendor said the key back; it is redacted before the client sees it (E7).
  assert.ok(!returned.includes(MODEL_KEY), returned);
  assert.match(returned, /the key was/);
  assert.deepEqual(e.sent[0]?.headers.filter((one) => one.name.toLowerCase() === 'authorization'), [{ name: 'authorization', value: `Bearer ${MODEL_KEY}` }]);
  const expected = Math.ceil((200 * 3_000_000 + 100 * 300_000 + 40 * 15_000_000) / 1_000_000);
  assert.deepEqual(spentOf(e.entries), [{ amount: expected, source: { kind: 'Reported', tokens: { input: 200, output: 40, cacheRead: 100, cacheWrite: 0 } } }]);
});

test('29.4: a streamed OpenAI call is charged from its response.completed event', () => {
  const meter = new UsageMeter('openai', true);
  const events = sse([
    { type: 'response.created', response: { id: 'r' } },
    { type: 'response.output_text.delta', delta: 'Hi' },
    { type: 'response.completed', response: { id: 'r', usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 0 }, output_tokens: 7 } } },
  ]).join('');
  // Split anywhere, as a network splits it.
  const bytes = new TextEncoder().encode(events);
  for (let at = 0; at < bytes.length; at += 13) meter.push(bytes.slice(at, at + 13));
  assert.deepEqual(meter.end(), some({ input: 50, output: 7, cacheRead: 0, cacheWrite: 0 }));
  const cut = new UsageMeter('anthropic', true);
  cut.push(new TextEncoder().encode(ANTHROPIC_STREAM.slice(0, 2).join('')));
  assert.deepEqual(cut.end(), none, 'a stream cut before its message_delta says nothing final');
});

test('29.4: a streamed answer is read in time linear in its size, however many pieces a line comes in', () => {
  // Found by fuzzing (P6): the whole line so far was searched again for its end at each piece, so a line of 1 MB in pieces of 64 bytes took four seconds.
  const meter = new UsageMeter('openai', true);
  const encoder = new TextEncoder();
  const line = encoder.encode(`data: {"type":"response.output_text.delta","delta":"${'a'.repeat(4_000_000)}"}\n\n`);
  const started = performance.now();
  for (let at = 0; at < line.length; at += 64) meter.push(line.subarray(at, at + 64));
  meter.push(encoder.encode(`data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 0 }, output_tokens: 7 } } })}\n\n`));
  assert.deepEqual(meter.end(), some({ input: 50, output: 7, cacheRead: 0, cacheWrite: 0 }));
  assert.ok(performance.now() - started < 5000);
});

test('29.4, E9: an OpenAI call is charged for the tokens it wrote to the cache as cache writes, apart from plain input', () => {
  // The input count includes what was read from the cache and what was written to it, each priced apart.
  const written = new UsageMeter('openai', false);
  written.push(new TextEncoder().encode(JSON.stringify({ usage: { input_tokens: 300, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 150 }, output_tokens: 40 } })));
  assert.deepEqual(written.end(), some({ input: 50, output: 40, cacheRead: 100, cacheWrite: 150 }));
  const overstated = new UsageMeter('openai', false);
  overstated.push(new TextEncoder().encode(JSON.stringify({ usage: { input_tokens: 300, input_tokens_details: { cached_tokens: 200, cache_write_tokens: 150 }, output_tokens: 40 } })));
  assert.deepEqual(overstated.end(), none, 'parts larger than the whole say nothing usable, and the bound is charged');
});

test('29.4: a stream cut short is charged the most the call could cost, never less', async () => {
  const broken = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(ANTHROPIC_STREAM[0] ?? ''));
      controller.error(new Error('connection reset'));
    },
  });
  const e = await edge(() => ({ status: 200, headers: [{ name: 'content-type', value: 'text/event-stream' }], body: broken }));
  const request = call('/anthropic/v1/messages', { model: 'claude-test', max_tokens: 2000, stream: true, messages: [] });
  const size = (await request.clone().arrayBuffer()).byteLength;
  const response = await e.handler(request);
  await assert.rejects(response.text());
  const bound = edgeSpendBound(size, 2000, PRICING);
  const [spent] = spentOf(e.entries);
  assert.ok(typeof spent === 'object' && spent !== null && 'amount' in spent && 'source' in spent);
  assert.equal(spent.amount, bound);
  assert.equal((spent.source as { kind: string }).kind, 'Bounded');
  assert.ok(bound > 2000 * 15, 'the bound covers the whole output limit');
});

test('29.4: without the token, from a web page, off the routes, or too large, a call is refused and nothing is sent', async () => {
  const e = await edge(() => ({ status: 200, body: '{}' }));
  const body = { model: 'claude-test', max_tokens: 10, messages: [] };
  const refusals: [Request, number, RegExp][] = [
    [call('/anthropic/v1/messages', body, {}), 401, /token is missing or wrong/],
    [call('/anthropic/v1/messages', body, { 'x-api-key': `${TOKEN}x` }), 401, /token is missing or wrong/],
    [call('/anthropic/v1/messages', body, { 'x-api-key': TOKEN, origin: 'https://evil.example' }), 403, /not web pages/],
    [call('/anthropic/v1/complete', body), 404, /nothing at \/anthropic\/v1\/complete/],
    [new Request(`${BASE}/anthropic/v1/messages`, { headers: { 'x-api-key': TOKEN } }), 404, /a call is a POST/],
    [call('/anthropic/v1/messages', { ...body, padding: 'x'.repeat(20_000) }), 413, /at most 10000 bytes/],
    [call('/anthropic/v1/messages', { model: 'claude-other', max_tokens: 10 }), 400, /names no anthropic model "claude-other"/],
    [call('/anthropic/v1/messages', { model: 'claude-test' }), 400, /"max_tokens" is required here/],
    [call('/openai/v1/responses', { model: 'gpt-test', input: 'x' }, { authorization: `Bearer ${TOKEN}` }), 400, /"max_output_tokens" is required here/],
  ];
  for (const [request, status, reason] of refusals) {
    const response = await e.handler(request);
    assert.equal(response.status, status, request.url);
    assert.match(messageOf(await response.json()), reason);
  }
  // In the shape each SDK reads, so the reason reaches the other agent's user.
  const openai = await e.handler(call('/openai/v1/responses', {}, {}));
  assert.deepEqual(Object.keys((await openai.json()) as object), ['error']);
  assert.equal(e.sent.length, 0);
});

test('29.4, E5: a call that holds another secret in its body is refused by the proxy\'s scan, and one whose role has no rule for the host is refused by its rules', async () => {
  const e = await edge(() => ({ status: 200, body: '{}' }));
  // A secret bound to another host: the other agent read it somewhere, and it does not leave for the vendor.
  const leaking = await e.handler(call('/anthropic/v1/messages', { model: 'claude-test', max_tokens: 10, messages: [{ role: 'user', content: `here: ${GITHUB_TOKEN}` }] }));
  assert.equal(leaking.status, 403);
  const said = await leaking.text();
  assert.ok(!said.includes(GITHUB_TOKEN));
  assert.match(said, /github-token/);
  assert.equal(e.sent.length, 0);

  const strict = createEgressProxy({ parameters: { ...vendorParameters(), rules: [rule('anthropic', 'api.anthropic.com', ['POST'], '/v1/messages', ['reviewer'])] }, secrets, transport: fakeTransport(() => ({ status: 200 })).transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });
  const ruled = await edgeHandler({ ...(await baseOptions()), proxy: strict });
  const refused = await ruled(call('/anthropic/v1/messages', { model: 'claude-test', max_tokens: 10 }));
  assert.equal(refused.status, 403);
  assert.match(messageOf(await refused.json()), /no rule allows role coder to send POST to api\.anthropic\.com\/v1\/messages/);
});

async function baseOptions(): Promise<EdgeOptions> {
  const ids = ['edge-x-1', 'edge-x-2'];
  return {
    proxy: createEgressProxy({ parameters: vendorParameters(), secrets, transport: fakeTransport(() => ({ status: 200 })).transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] }),
    role: CODER,
    outputLimits: REFUSE_BOTH,
    gate: async () => ({ kind: 'Passed', after: async () => undefined }),
    prices: () => some(PRICING),
    ledger: { call: () => undefined, sending: () => undefined, record: () => undefined, spent: () => undefined },
    nextCall: () => {
      const id = EffectId.parse(ids.shift() ?? 'edge-x-9');
      if (!id.ok) throw new Error('not an effect id');
      return id.value;
    },
    stopped: () => none,
    token: TOKEN,
    maxRequestBytes: 10_000,
    maxConcurrent: 2,
    observe: { now: () => 0, refused: () => undefined, call: () => ({ record: () => undefined, spent: () => undefined }) },
  };
}

test('29.4, E9: once what was spent is over the role\'s budget the next call is refused, and a proxy started again from the ledger\'s usage still refuses it', async () => {
  const reply = (): Reply => ({ status: 200, headers: [{ name: 'content-type', value: 'text/event-stream' }], body: ANTHROPIC_STREAM });
  const e = await edge(reply, { spend: 5000 });
  const body = { model: 'claude-test', max_tokens: 1024, stream: true, messages: [] };
  const first = await e.handler(call('/anthropic/v1/messages', body));
  assert.equal(first.status, 200);
  await first.text();
  const second = await e.handler(call('/anthropic/v1/messages', body));
  assert.equal(second.status, 403);
  assert.match(await second.text(), /budget/i);
  assert.equal(e.sent.length, 1);

  const again = await edge(reply, { spend: 5000, initial: e.usage() });
  assert.equal((await again.handler(call('/anthropic/v1/messages', body))).status, 403);
  assert.equal(again.sent.length, 0);
});

test('29.4, 26.3: a BeforeEgress hook that refuses a call stops it before the proxy decides, and the refusal is recorded', async () => {
  const records: EgressRecord[] = [];
  const e = await edge(() => ({ status: 200, body: '{}' }), {
    gate: async () => {
      const hook = HookName.parse('no-models');
      if (!hook.ok) throw new Error('not a hook name');
      return { kind: 'Refused', hook: hook.value, reason: 'not today' };
    },
  });
  const response = await e.handler(call('/anthropic/v1/messages', { model: 'claude-test', max_tokens: 10 }));
  assert.equal(response.status, 403);
  assert.match(await response.text(), /not today/);
  for (const entry of e.entries) if (entry.kind === 'Record') records.push(entry.detail as EgressRecord);
  assert.equal(records[0]?.disposition.kind, 'Denied');
  assert.equal(e.sent.length, 0);
});

test('31, OB2: the host is told of each call for its signals: a refusal before the call is read, and a call\'s hops and cost, with the caller\'s traceparent', async () => {
  const e = await edge(() => ({ status: 200, headers: [{ name: 'content-type', value: 'text/event-stream' }], body: ANTHROPIC_STREAM }));
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const refused = await e.handler(call('/anthropic/v1/messages', { model: 'claude-test', max_tokens: 1 }, { 'x-api-key': 'not the token', traceparent }));
  assert.equal(refused.status, 401);
  const response = await e.handler(call('/anthropic/v1/messages', { model: 'claude-test', max_tokens: 1024, stream: true, messages: [] }, { 'x-api-key': TOKEN, traceparent }));
  await response.text();
  const expected = Math.ceil((1000 * 3_000_000 + 200 * 300_000 + 500 * 15_000_000) / 1_000_000);
  assert.deepEqual(e.observed, [
    ['Refused', 401, 'the token is missing or wrong (give it where the API key would go)', some(traceparent)],
    ['Call', 'edge-test-1', 'anthropic', 'claude-test', some(traceparent)],
    ['Record', 'edge-test-1', 'Sent'],
    ['Spent', 'edge-test-1', expected, 'Reported'],
  ]);
});

test('29.3, I5: a call that sets no output limit is given the one the role\'s setting names, on either route, written into the body that is sent, charged as its bound and recorded', async () => {
  const e = await edge(() => ({ status: 200, headers: [{ name: 'content-type', value: 'text/plain' }], body: 'not usage' }), { outputLimits: { role: CODER, anthropic: insert(2048), openai: insert(4096) } });
  const anthropic = await e.handler(call('/anthropic/v1/messages', { model: 'claude-test', messages: [{ role: 'user', content: 'hi' }] }));
  assert.equal(anthropic.status, 200);
  await anthropic.text();
  const openaiBody = ` \n{"model":"gpt-test","input":"hi"}`;
  const openai = await e.handler(new Request(`${BASE}/openai/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: openaiBody }));
  assert.equal(openai.status, 200);
  await openai.text();

  // The member goes first; everything the client wrote follows as it was written.
  const bodies = e.sent.map((sent) => sent.body ?? new Uint8Array(0));
  assert.deepEqual(
    bodies.map((bytes) => new TextDecoder().decode(bytes)),
    ['{"max_tokens":2048,"model":"claude-test","messages":[{"role":"user","content":"hi"}]}', ` \n{"max_output_tokens":4096,"model":"gpt-test","input":"hi"}`],
  );
  // The answer said nothing usable, so each call is charged its bound, with the inserted limit as its output.
  assert.deepEqual(spentOf(e.entries), [
    { amount: edgeSpendBound(bodies[0]?.length ?? 0, 2048, PRICING), source: { kind: 'Bounded', why: 'the response did not say what it used' } },
    { amount: edgeSpendBound(bodies[1]?.length ?? 0, 4096, PRICING), source: { kind: 'Bounded', why: 'the response did not say what it used' } },
  ]);
  assert.deepEqual(
    e.entries.filter((entry) => entry.kind === 'Inserted').map((entry) => entry.detail),
    [{ field: 'max_tokens', tokens: 2048 }, { field: 'max_output_tokens', tokens: 4096 }],
  );
});

test('29.3: a limit the call sets is kept as it is, one it sets wrongly is refused, and a route whose setting is Refuse refuses a call without one', async () => {
  const e = await edge(() => ({ status: 200, body: '{}' }), { outputLimits: { role: CODER, anthropic: REFUSE, openai: insert(4096) } });
  const openai = { authorization: `Bearer ${TOKEN}` };
  const kept = await e.handler(call('/openai/v1/responses', { model: 'gpt-test', input: 'x', max_output_tokens: 100 }, openai));
  assert.equal(kept.status, 200);
  await kept.text();
  assert.equal(e.entries.filter((entry) => entry.kind === 'Inserted').length, 0);
  const refusals: [Request, RegExp][] = [
    [call('/openai/v1/responses', { model: 'gpt-test', input: 'x', max_output_tokens: 'many' }, openai), /"max_output_tokens" is required here/],
    [call('/openai/v1/responses', { model: 'gpt-test', input: 'x', max_output_tokens: 0 }, openai), /"max_output_tokens" is required here/],
    [call('/openai/v1/responses', { model: 'gpt-test', input: 'x', max_output_tokens: null }, openai), /"max_output_tokens" is required here/],
    [call('/anthropic/v1/messages', { model: 'claude-test', messages: [] }), /"max_tokens" is required here/],
  ];
  for (const [request, reason] of refusals) {
    const response = await e.handler(request);
    assert.equal(response.status, 400);
    assert.match(messageOf(await response.json()), reason);
  }
  assert.equal(e.sent.length, 1);
});

test('29.4, 26.3: when the gate fails after the vendor answered, the response is cancelled and the call is charged its bound', async () => {
  let cancelled = false;
  const answer = new ReadableStream<Uint8Array>({
    pull: () => new Promise(() => undefined),
    cancel: () => {
      cancelled = true;
    },
  });
  const e = await edge(() => ({ status: 200, headers: [{ name: 'content-type', value: 'text/event-stream' }], body: answer }), {
    gate: async () => ({
      kind: 'Passed',
      after: async () => {
        throw new Error('the AfterEgress hook failed');
      },
    }),
  });
  const request = call('/anthropic/v1/messages', { model: 'claude-test', max_tokens: 1000, stream: true, messages: [] });
  const size = (await request.clone().arrayBuffer()).byteLength;
  await assert.rejects(e.handler(request), /the AfterEgress hook failed/);
  assert.ok(cancelled, 'the vendor was told the response is not wanted');
  const bound = edgeSpendBound(size, 1000, PRICING);
  assert.deepEqual(spentOf(e.entries), [{ amount: bound, source: { kind: 'Bounded', why: 'the egress gate failed after the vendor answered' } }]);
  assert.equal(e.usage().perRole.find((entry) => entry.role === CODER)?.usage.spend, bound);
});

test('29.4, 26.3: when the gate fails after the transport failed, the call is still charged its bound', async () => {
  const e = await edge(
    () => {
      throw new Error('connection refused');
    },
    {
      gate: async () => ({
        kind: 'Passed',
        after: async () => {
          throw new Error('the AfterEgress hook failed');
        },
      }),
    },
  );
  const request = call('/anthropic/v1/messages', { model: 'claude-test', max_tokens: 1000, messages: [] });
  const size = (await request.clone().arrayBuffer()).byteLength;
  await assert.rejects(e.handler(request), /the AfterEgress hook failed/);
  const [spent] = spentOf(e.entries);
  assert.ok(typeof spent === 'object' && spent !== null && 'amount' in spent && 'source' in spent);
  assert.equal(spent.amount, edgeSpendBound(size, 1000, PRICING));
  assert.equal((spent.source as { kind: string }).kind, 'Bounded');
});
