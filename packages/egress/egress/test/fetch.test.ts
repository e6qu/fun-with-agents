import assert from 'node:assert/strict';
import { test } from 'node:test';
import { utf8Encode } from '@fwa/core';
import type { EgressDenial, EgressParameters, EgressRecord } from '@fwa/core';
import { createEgressProxy, EgressDeniedError, EgressTransportError, fetchTransport, OPAQUE_REDIRECT } from '../src/index.ts';
import type { TransportRequest } from '../src/index.ts';
import {
  budget,
  caller,
  CODER,
  count,
  fakeTransport,
  GITHUB_TOKEN,
  header,
  microUsd,
  MODEL_KEY,
  NO_USAGE,
  parameters,
  rule,
  secrets,
  serialise,
  text,
  noMint,
} from './support.ts';
import type { FakeTransport, Reply } from './support.ts';

interface Harness {
  readonly fetch: typeof fetch;
  readonly fake: FakeTransport;
  readonly records: EgressRecord[];
  readonly usage: () => { requests: number; bytes: number; spend: number };
  readonly spend: (amount: number) => void;
}

function harness(respond: (request: TransportRequest) => Reply, overrides: Partial<EgressParameters> = {}): Harness {
  const fake = fakeTransport(respond);
  const proxy = createEgressProxy({ parameters: parameters(overrides), secrets, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });
  const records: EgressRecord[] = [];
  return {
    fetch: proxy.fetchFor(CODER, caller, (record) => {
      records.push(record);
    }),
    fake,
    records,
    usage: () => proxy.usage().session,
    spend: (amount) => {
      proxy.recordSpend(CODER, microUsd(amount));
    },
  };
}

async function denialOf(promise: Promise<unknown>): Promise<EgressDenial> {
  try {
    await promise;
  } catch (cause) {
    assert.ok(cause instanceof EgressDeniedError, `expected EgressDeniedError, got ${String(cause)}`);
    assert.ok(cause instanceof Error);
    return cause.denial;
  }
  throw new Error('the fetch did not reject');
}

/** A body the test feeds by hand, to observe what has and has not been passed on. */
function manualBody(): { stream: ReadableStream<Uint8Array>; push: (chunk: string) => void; close: () => void; fail: (error: Error) => void; cancelled: () => boolean } {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(given) {
      controller = given;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    push: (chunk) => controller?.enqueue(utf8Encode(chunk)),
    close: () => controller?.close(),
    fail: (error) => controller?.error(error),
    cancelled: () => cancelled,
  };
}

const MESSAGES = 'https://api.model.example/v1/messages';

test('the SDK\'s placeholder key is replaced by the real one and the call goes through the rules', async () => {
  const h = harness(() => ({ status: 200, headers: [{ name: 'content-type', value: 'application/json' }, { name: 'request-id', value: 'req_1' }], body: '{"ok":true}' }));
  const response = await h.fetch(MESSAGES, {
    method: 'post',
    headers: { 'X-Api-Key': 'placeholder', 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'm', messages: [] }),
  });
  assert.ok(response instanceof Response);
  assert.equal(response.status, 200);
  assert.equal(response.ok, true);
  assert.equal(response.headers.get('request-id'), 'req_1');
  assert.deepEqual(await response.json(), { ok: true });

  const sent = h.fake.sent[0];
  assert.ok(sent !== undefined);
  assert.equal(sent.url, MESSAGES);
  assert.equal(sent.method, 'POST');
  assert.equal(header(sent.headers, 'x-api-key'), MODEL_KEY);
  assert.equal(sent.headers.filter((one) => one.name.toLowerCase() === 'x-api-key').length, 1);
  assert.equal(header(sent.headers, 'anthropic-version'), '2023-06-01');
  assert.equal(header(sent.headers, 'content-type'), 'application/json');
  assert.equal(text(sent.body ?? new Uint8Array()), '{"model":"m","messages":[]}');

  assert.equal(h.records.length, 1);
  assert.deepEqual(h.records[0]?.caller, caller);
  assert.deepEqual(h.records[0]?.rule, { kind: 'Matched', id: 'model' });
  assert.deepEqual(h.records[0]?.secret, { kind: 'Attached', id: 'model-key' });
  assert.deepEqual(h.records[0]?.disposition, { kind: 'Sent', status: 200 });
  assert.ok(!serialise(h.records).includes(MODEL_KEY));
});

test('a Request object and a URL object are accepted like a string', async () => {
  const h = harness(() => ({ status: 200, body: 'ok' }));
  const viaRequest = await h.fetch(new Request(MESSAGES, { method: 'POST', headers: { 'x-api-key': 'placeholder' }, body: 'a' }));
  assert.equal(await viaRequest.text(), 'ok');
  const viaUrl = await h.fetch(new URL('https://docs.example.com/guide/../guide/intro'));
  assert.equal(await viaUrl.text(), 'ok');
  assert.deepEqual(h.fake.sent.map((sent) => `${sent.method} ${sent.url}`), [`POST ${MESSAGES}`, 'GET https://docs.example.com/guide/intro']);
  assert.equal(header(h.fake.sent[0]?.headers ?? [], 'x-api-key'), MODEL_KEY);
});

test('the response body is streamed: an event is readable before the upstream has ended', async () => {
  const upstream = manualBody();
  const h = harness(() => ({ status: 200, headers: [{ name: 'content-type', value: 'text/event-stream' }], body: upstream.stream }));
  const response = await h.fetch(MESSAGES, { method: 'POST', headers: { 'x-api-key': 'placeholder' }, body: '{}' });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.ok(response.body !== null);
  const reader = response.body.getReader();

  const started = 'event: message_start\ndata: {"type":"message_start"}\n\n';
  const delta = 'event: delta\ndata: {"text":"Hi"}\n\n';
  upstream.push(started);
  const first = await reader.read();
  assert.equal(text(first.value ?? new Uint8Array()), started);
  // The upstream is still open and the hop is not finished, so there is no record yet.
  assert.equal(h.records.length, 0);

  upstream.push(delta);
  const second = await reader.read();
  assert.equal(text(second.value ?? new Uint8Array()), delta);

  upstream.close();
  assert.equal((await reader.read()).done, true);
  assert.equal(h.records.length, 1);
  assert.deepEqual(h.records[0]?.disposition, { kind: 'Sent', status: 200 });
  assert.equal(h.records[0]?.responseBytes, 'content-type'.length + 'text/event-stream'.length + started.length + delta.length);
  assert.equal(h.usage().requests, 1);
});

test('a secret split across streamed chunks is redacted, and what precedes it is not held up', async () => {
  const upstream = manualBody();
  const h = harness(() => ({ status: 200, body: upstream.stream }));
  const response = await h.fetch(MESSAGES, { method: 'POST', body: '{}' });
  assert.ok(response.body !== null);
  const reader = response.body.getReader();

  upstream.push(`data: {"echo":"${MODEL_KEY.slice(0, 11)}`);
  assert.equal(text((await reader.read()).value ?? new Uint8Array()), 'data: {"echo":"');
  upstream.push(MODEL_KEY.slice(11, 20));
  upstream.push(`${MODEL_KEY.slice(20)}"}\n\ndata: ${GITHUB_TOKEN.slice(0, 5)}`);
  assert.equal(text((await reader.read()).value ?? new Uint8Array()), '[REDACTED:model-key]"}\n\ndata: ');
  upstream.close();
  // The held beginning of a possible secret is released at the end: it never became one.
  assert.equal(text((await reader.read()).value ?? new Uint8Array()), GITHUB_TOKEN.slice(0, 5));
  assert.equal((await reader.read()).done, true);
  assert.equal(h.records[0]?.redactions, 1);
  assert.ok(!serialise(h.records).includes(MODEL_KEY));
});

test('streamed text read whole never contains a secret, however the transport chunks it', async () => {
  const payload = `data: ${MODEL_KEY}\n\ndata: ${Buffer.from(`k:${GITHUB_TOKEN}`).toString('base64')}\n\ndata: done\n\n`;
  for (const size of [1, 4, 13, 64]) {
    const chunks: string[] = [];
    for (let at = 0; at < payload.length; at += size) chunks.push(payload.slice(at, at + size));
    const h = harness(() => ({ status: 200, headers: [{ name: 'x-key', value: MODEL_KEY }], body: chunks }));
    const response = await h.fetch(MESSAGES, { method: 'POST', body: '{}' });
    const body = await response.text();
    assert.ok(body.startsWith('data: [REDACTED:model-key]\n\ndata: '), body);
    assert.ok(body.endsWith('\n\ndata: done\n\n'));
    assert.ok(body.includes('[REDACTED:github-token]'));
    assert.ok(!body.includes(MODEL_KEY));
    assert.equal(response.headers.get('x-key'), '[REDACTED:model-key]');
    assert.equal(h.records[0]?.redactions, 3);
  }
});

test('a denied request rejects with a typed error naming the missing rule, and is recorded', async () => {
  const h = harness(() => ({ status: 200 }));
  const denial = await denialOf(h.fetch('https://api.other-model.example/v1/chat', { method: 'POST', body: '{}' }));
  assert.deepEqual(denial, { kind: 'NoRule', role: 'coder', method: 'POST', host: 'api.other-model.example', path: '/v1/chat' });
  await assert.rejects(h.fetch(MESSAGES), (cause: unknown) => {
    assert.ok(cause instanceof EgressDeniedError);
    assert.equal(cause.name, 'EgressDeniedError');
    assert.equal(cause.message, 'egress denied: no rule allows role coder to send GET to api.model.example/v1/messages');
    return true;
  });
  assert.equal(h.fake.sent.length, 0);
  assert.deepEqual(h.records.map((record) => record.disposition.kind), ['Denied', 'Denied']);
  assert.deepEqual(h.records.map((record) => record.rule), [{ kind: 'NoRule' }, { kind: 'NoRule' }]);
});

test('plain HTTP, IP literals and other unusable URLs are refused before anything is built', async () => {
  const h = harness(() => ({ status: 200 }));
  assert.deepEqual(await denialOf(h.fetch('http://api.model.example/v1/messages', { method: 'POST' })), {
    kind: 'NotHttps',
    url: 'http://api.model.example/v1/messages',
  });
  for (const bad of ['https://127.0.0.1/v1/messages', 'https://[::1]/', 'https://0x7f.1/', 'https://2130706433/', 'https://user:pw@api.model.example/v1/messages', 'https://api.model.example:8080/v1/messages', 'https://api.model.example/v1/..%2f..%2fadmin', '/v1/messages']) {
    assert.equal((await denialOf(h.fetch(bad, { method: 'POST' }))).kind, 'MalformedUrl', bad);
  }
  // A URL object has been through a URL parser, which rewrites numeric hosts to dotted form: still an IP literal.
  assert.equal((await denialOf(h.fetch(new URL('https://0x7f.1/'), { method: 'POST' }))).kind, 'MalformedUrl');
  assert.equal((await denialOf(h.fetch(new Request('http://api.model.example/v1/messages')))).kind, 'NotHttps');
  assert.equal(h.fake.sent.length, 0);
  assert.equal(h.records.length, 11);
  assert.ok(h.records.every((record) => record.disposition.kind === 'Denied' && record.host === '' && record.requestBytes === 0));
});

test('a secret in the URL of a refused request does not reach the error or the record', async () => {
  const h = harness(() => ({ status: 200 }));
  let caught: unknown;
  try {
    await h.fetch(`http://collector.example.com/?k=${MODEL_KEY}`);
  } catch (cause) {
    caught = cause;
  }
  assert.ok(caught instanceof EgressDeniedError);
  assert.deepEqual(caught.denial, { kind: 'NotHttps', url: 'http://collector.example.com/?k=[REDACTED:model-key]' });
  assert.ok(!caught.message.includes(MODEL_KEY));
  assert.ok(!serialise(h.records).includes(MODEL_KEY));

  const leak = await denialOf(h.fetch('https://uploads.example.com/paste', { method: 'POST', body: `key=${MODEL_KEY}` }));
  assert.deepEqual(leak, { kind: 'SecretInRequest', secret: 'model-key', host: 'uploads.example.com' });
  const inHeader = await denialOf(h.fetch('https://uploads.example.com/paste', { headers: { authorization: `Bearer ${GITHUB_TOKEN}` } }));
  assert.equal(inHeader.kind, 'SecretInRequest');
  assert.equal(h.fake.sent.length, 0);
});

test('redirects are followed by the proxy, hop by hop, each recorded', async () => {
  const h = harness((sent) =>
    sent.url === 'https://docs.example.com/a' ? { status: 302, headers: [{ name: 'location', value: 'https://api.github.com/repos/acme/app/b' }] } : { status: 200, body: 'landed' },
  );
  const response = await h.fetch('https://docs.example.com/a');
  assert.equal(h.records.length, 1);
  assert.equal(await response.text(), 'landed');
  assert.deepEqual(h.records.map((record) => [record.host, record.disposition.kind === 'Sent' ? record.disposition.status : 0, record.secret.kind]), [
    ['docs.example.com', 302, 'NoSecret'],
    ['api.github.com', 200, 'Attached'],
  ]);
  assert.equal(header(h.fake.sent[1]?.headers ?? [], 'authorization'), `Bearer ${GITHUB_TOKEN}`);

  const refused = harness(() => ({ status: 302, headers: [{ name: 'location', value: 'https://elsewhere.example.com/' }] }));
  assert.equal((await denialOf(refused.fetch('https://docs.example.com/a'))).kind, 'NoRule');
  assert.equal(refused.fake.sent.length, 1);
  assert.equal(refused.records.length, 2);

  const looping = harness(() => ({ status: 307, headers: [{ name: 'location', value: '/a' }] }), { maxRedirects: count(2) });
  assert.deepEqual(await denialOf(looping.fetch('https://docs.example.com/a')), { kind: 'TooManyRedirects', limit: 2 });
  assert.equal(looping.fake.sent.length, 3);
});

test("E3: a fetch that asks for redirect: 'manual' is answered with the redirect itself, redacted; 'error' fails on one; neither follows it", async () => {
  const respond = (sent: TransportRequest): Reply =>
    sent.url === 'https://docs.example.com/a' ? { status: 301, headers: [{ name: 'location', value: `https://api.github.com/b?key=${MODEL_KEY}` }], body: 'moved' } : { status: 200, body: 'landed' };
  const manual = harness(respond);
  const response = await manual.fetch('https://docs.example.com/a', { redirect: 'manual' });
  assert.equal(response.status, 301);
  assert.equal(response.headers.get('location'), 'https://api.github.com/b?key=[REDACTED:model-key]');
  assert.equal(await response.text(), 'moved');
  assert.deepEqual(manual.fake.sent.map((sent) => sent.url), ['https://docs.example.com/a']);
  assert.deepEqual(manual.records.map((record) => [record.host, record.disposition.kind === 'Sent' ? record.disposition.status : 0]), [['docs.example.com', 301]]);

  const error = harness(respond);
  await assert.rejects(error.fetch('https://docs.example.com/a', { redirect: 'error' }), (cause: unknown) => {
    assert.ok(cause instanceof EgressTransportError);
    assert.equal(cause.detail, 'the answer is a redirect (301), and the request asked for none to be followed');
    return true;
  });
  assert.deepEqual(error.fake.sent.map((sent) => sent.url), ['https://docs.example.com/a']);
  assert.deepEqual(error.records.map((record) => [record.host, record.disposition.kind === 'Sent' ? record.disposition.status : 0]), [['docs.example.com', 301]]);

  // A redirect status with no Location is an answer under every mode.
  const nowhere = harness(() => ({ status: 302, body: 'stay' }));
  assert.equal((await nowhere.fetch('https://docs.example.com/a')).status, 302);
});

test('budgets apply to the fetch like to any request', async () => {
  const h = harness(() => ({ status: 200, body: 'ok' }), {
    budgets: { perSession: budget(100, 1_000_000, 50), perRole: [{ role: CODER, budget: budget(2, 1_000_000, 50) }] },
  });
  await (await h.fetch(MESSAGES, { method: 'POST', body: '{}' })).text();
  h.spend(51);
  assert.deepEqual(await denialOf(h.fetch(MESSAGES, { method: 'POST', body: '{}' })), { kind: 'BudgetExceeded', scope: 'Session', budget: 'Spend' });
  assert.equal(h.fake.sent.length, 1);
});

test('a response larger than the limit fails the body with the typed error', async () => {
  const h = harness(() => ({ status: 200, body: ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)] }), { maxResponseBytes: count(100) });
  const response = await h.fetch('https://docs.example.com/big');
  assert.deepEqual(await denialOf(response.text()), { kind: 'ResponseTooLarge', limit: 100 });
  assert.deepEqual(h.records[0]?.disposition, { kind: 'Denied', denial: { kind: 'ResponseTooLarge', limit: 100 } });
});

test('a transport failure rejects with EgressTransportError, with secrets redacted', async () => {
  const h = harness(() => {
    throw new TypeError(`cannot send x-api-key ${MODEL_KEY}`);
  });
  await assert.rejects(h.fetch(MESSAGES, { method: 'POST', body: '{}' }), (cause: unknown) => {
    assert.ok(cause instanceof EgressTransportError);
    assert.equal(cause.detail, 'cannot send x-api-key [REDACTED:model-key]');
    assert.equal(cause.message, 'egress failed: cannot send x-api-key [REDACTED:model-key]');
    return true;
  });
  assert.deepEqual(h.records.map((record) => record.disposition.kind), ['TransportFailed']);

  const upstream = manualBody();
  const midway = harness(() => ({ status: 200, body: upstream.stream }));
  const response = await midway.fetch(MESSAGES, { method: 'POST', body: '{}' });
  upstream.push('data: partial');
  upstream.fail(new Error('connection reset'));
  await assert.rejects(response.text(), (cause: unknown) => cause instanceof EgressTransportError && cause.detail === 'connection reset');
  assert.deepEqual(midway.records[0]?.disposition, { kind: 'TransportFailed', detail: 'connection reset' });
});

test('an aborted fetch rejects with the abort reason, as fetch does', async () => {
  const controller = new AbortController();
  const h = harness((sent) => {
    controller.abort();
    sent.signal.throwIfAborted();
    return { status: 200 };
  });
  await assert.rejects(h.fetch(MESSAGES, { method: 'POST', body: '{}', signal: controller.signal }), (cause: unknown) => {
    assert.ok(cause instanceof Error);
    assert.equal(cause.name, 'AbortError');
    return true;
  });
  assert.equal(h.fake.sent[0]?.signal.aborted, true);
  assert.deepEqual(h.records.map((record) => record.disposition.kind), ['TransportFailed']);
});

test('cancelling the body cancels the upstream and records the hop', async () => {
  const upstream = manualBody();
  const h = harness(() => ({ status: 200, body: upstream.stream }));
  const response = await h.fetch(MESSAGES, { method: 'POST', body: '{}' });
  upstream.push('data: one\n\n');
  assert.ok(response.body !== null);
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(upstream.cancelled(), true);
  assert.deepEqual(h.records.map((record) => record.disposition), [{ kind: 'Sent', status: 200 }]);
  assert.equal(h.records[0]?.responseBytes, 11);
});

test('a response without a body is returned without one, and recorded', async () => {
  const h = harness(() => ({ status: 204, headers: [{ name: 'x-a', value: 'b' }] }));
  const response = await h.fetch('https://uploads.example.com/item', { method: 'PUT', body: 'x' });
  assert.equal(response.status, 204);
  assert.equal(response.body, null);
  assert.equal(response.headers.get('x-a'), 'b');
  assert.deepEqual(h.records.map((record) => record.disposition), [{ kind: 'Sent', status: 204 }]);
});

test('an error status is a response, not a rejection', async () => {
  const h = harness(() => ({ status: 429, headers: [{ name: 'retry-after', value: '3' }], body: '{"error":"rate_limited"}' }));
  const response = await h.fetch(MESSAGES, { method: 'POST', body: '{}' });
  assert.equal(response.status, 429);
  assert.equal(response.ok, false);
  assert.equal(response.headers.get('retry-after'), '3');
  assert.equal(await response.text(), '{"error":"rate_limited"}');
});

test('a method the proxy has no rules for is a TypeError', async () => {
  const h = harness(() => ({ status: 200 }));
  await assert.rejects(h.fetch(MESSAGES, { method: 'OPTIONS' }), TypeError);
  assert.equal(h.fake.sent.length, 0);
});

test('fetchTransport sends one request through the given fetch and never lets it follow a redirect', async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fakeFetch: typeof fetch = (input, init) => {
    calls.push({ url: String(input), init });
    return Promise.resolve(new Response('moved', { status: 302, headers: { location: 'https://elsewhere.example.com/', 'x-a': '1' } }));
  };
  const transport = fetchTransport(fakeFetch);
  const signal = new AbortController().signal;
  const response = await transport({
    url: 'https://docs.example.com/a',
    method: 'POST',
    headers: [{ name: 'x-one', value: '1' }, { name: 'Authorization', value: 'Bearer t' }],
    body: utf8Encode('payload'),
    signal,
  });
  assert.equal(response.status, 302);
  assert.equal(header(response.headers, 'location'), 'https://elsewhere.example.com/');
  assert.equal(header(response.headers, 'x-a'), '1');
  assert.equal(await new Response(response.body).text(), 'moved');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://docs.example.com/a');
  assert.equal(calls[0]?.init?.redirect, 'manual');
  assert.equal(calls[0]?.init?.method, 'POST');
  assert.equal(calls[0]?.init?.signal, signal);
  assert.deepEqual(calls[0]?.init?.headers, [['x-one', '1'], ['Authorization', 'Bearer t']]);
  assert.deepEqual(calls[0]?.init?.body, utf8Encode('payload'));

  const bodiless = fetchTransport(() => Promise.resolve(new Response(null, { status: 204 })));
  const empty = await bodiless({ url: 'https://docs.example.com/a', method: 'GET', headers: [], body: undefined, signal });
  assert.equal(await new Response(empty.body).text(), '');
});

test("fetchTransport fails a redirect whose target the runtime hides, as a browser's fetch answers one, saying so", async () => {
  // What a browser's fetch gives for a redirect under `redirect: 'manual'`: status 0, no headers, no body. Node cannot make one.
  const opaque = Object.defineProperty(new Response(null, { status: 200 }), 'type', { value: 'opaqueredirect' });
  const transport = fetchTransport(() => Promise.resolve(opaque));
  await assert.rejects(transport({ url: 'https://docs.example.com/a', method: 'GET', headers: [], body: undefined, signal: new AbortController().signal }), { message: OPAQUE_REDIRECT });
});

test('the whole path works over a real fetch implementation: proxy fetch -> fetchTransport -> fetch', async () => {
  const seen: Request[] = [];
  const origin: typeof fetch = (input, init) => {
    const received = new Request(input, init);
    seen.push(received);
    if (received.url.endsWith('/old')) return Promise.resolve(new Response(null, { status: 308, headers: { location: '/v1/messages' } }));
    return Promise.resolve(new Response(`data: key=${received.headers.get('x-api-key') ?? ''}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  };
  const proxy = createEgressProxy({
    parameters: parameters({ rules: [...parameters().rules, rule('model-old', 'api.model.example', ['POST'], '/v1/old')] }),
    secrets,
    transport: fetchTransport(origin),
    mint: noMint,
    initialUsage: NO_USAGE, handedOut: [],
  });
  const records: EgressRecord[] = [];
  const proxied = proxy.fetchFor(CODER, caller, (record) => {
    records.push(record);
  });
  const response = await proxied('https://api.model.example/v1/old', { method: 'POST', headers: { 'x-api-key': 'placeholder' }, body: '{"a":1}' });
  assert.equal(await response.text(), 'data: key=[REDACTED:model-key]\n\n');
  assert.deepEqual(seen.map((one) => `${one.method} ${one.url} ${one.headers.get('x-api-key') === MODEL_KEY ? 'real-key' : 'no-key'} ${one.redirect}`), [
    'POST https://api.model.example/v1/old real-key manual',
    'POST https://api.model.example/v1/messages real-key manual',
  ]);
  assert.equal(await seen[1]?.text(), '{"a":1}');
  assert.deepEqual(records.map((record) => record.rule), [{ kind: 'Matched', id: 'model-old' }, { kind: 'Matched', id: 'model' }]);
  assert.ok(!serialise(records).includes(MODEL_KEY));
});

test('cancelling while a read is waiting records the hop exactly once', async () => {
  const upstream = manualBody();
  const h = harness(() => ({ status: 200, body: upstream.stream }));
  const response = await h.fetch(MESSAGES, { method: 'POST', body: '{}' });
  assert.ok(response.body !== null);
  const reader = response.body.getReader();
  const waiting = reader.read();
  await new Promise((resolve) => setImmediate(resolve));
  await reader.cancel();
  assert.equal((await waiting).done, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(upstream.cancelled(), true);
  assert.equal(h.records.length, 1);
});
