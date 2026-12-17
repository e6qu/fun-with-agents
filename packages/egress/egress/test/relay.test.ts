// The relay (24.4): an agent without secrets hands every request to it. The
// real relay handler and the real relay client are joined directly here, with
// a fake upstream; the browser tests join them over HTTP.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { none } from '@fwa/core';
import type { EgressParameters, EgressRecord } from '@fwa/core';
import { createEgressProxy, EgressDeniedError, RELAY_PATH, RELAY_PROTOCOL_VERSION, relayCall, relayEgressProxy, relayHandler } from '../src/index.ts';
import type { EgressProxy, EgressUsageSnapshot, RelayObserver, RelayOptions, Transport, TransportRequest } from '../src/index.ts';
import { budget, caller, CODER, count, fakeTransport, MODEL_KEY, NO_USAGE, noMint, parameters, request, secrets, serialise, text } from './support.ts';
import type { FakeTransport, Reply } from './support.ts';

const UNOBSERVED: RelayObserver = { now: () => 0, refused: () => undefined, record: () => undefined };

const APP = 'https://app.example';
const RELAY = 'https://relay.example';
const TOKEN = 'relay-token-0123456789-abcdefghijklmnop';

interface Joined {
  readonly proxy: EgressProxy;
  readonly fake: FakeTransport;
  readonly handler: (request: Request) => Promise<Response>;
  /** Every call the client made to the relay, as the relay received it. */
  readonly calls: Request[];
}

interface JoinOptions {
  readonly relay?: Partial<RelayOptions>;
  readonly clientParameters?: EgressParameters;
  readonly token?: string;
  readonly origin?: string;
  readonly initialUsage?: EgressUsageSnapshot;
}

async function join(respond: (request: TransportRequest) => Reply, options: JoinOptions = {}): Promise<Joined> {
  const fake = fakeTransport(respond);
  const handler = await relayHandler({ parameters: parameters(), secrets, transport: fake.transport, mint: noMint, appOrigin: APP, token: TOKEN, maxRequestBytes: 1_000_000, maxConcurrent: 4, observe: UNOBSERVED, ...options.relay });
  const calls: Request[] = [];
  const proxy = relayEgressProxy({
    relay: RELAY,
    token: () => options.token ?? TOKEN,
    // What a browser does: the page's origin is stated by the browser, not by the page.
    fetch: (input, init) => {
      const call = new Request(input, init);
      call.headers.set('origin', options.origin ?? APP);
      calls.push(call.clone());
      return handler(call);
    },
    parameters: options.clientParameters ?? parameters(),
    initialUsage: options.initialUsage ?? NO_USAGE,
    handedOut: [],
    now: () => 0,
    traceparent: () => none,
  });
  return { proxy, fake, handler, calls };
}

const never = new AbortController().signal;

test('a request through the relay carries the secret upstream and nowhere else, and its record comes back (E3, E8)', async () => {
  const joined = await join(() => ({ status: 200, headers: [{ name: 'content-type', value: 'text/plain' }], body: `echo ${MODEL_KEY} done` }));
  const outcome = await joined.proxy.request(request('POST', 'https://api.model.example/v1/messages', { body: '{"q":1}' }), never);

  assert.equal(outcome.kind, 'Responded');
  assert.equal(joined.fake.sent.length, 1);
  assert.deepEqual(joined.fake.sent[0]?.headers.find((one) => one.name === 'x-api-key'), { name: 'x-api-key', value: MODEL_KEY });
  // The relay redacts the response before the browser sees it (E7).
  assert.ok(outcome.kind === 'Responded' && !text(outcome.response.body.bytes).includes(MODEL_KEY));
  assert.equal(outcome.records.length, 1);
  assert.deepEqual(outcome.records[0]?.secret, { kind: 'Attached', id: 'model-key' });
  assert.deepEqual(outcome.records[0]?.disposition, { kind: 'Sent', status: 200 });
  assert.equal(outcome.records[0]?.redactions, 1);
  // Nothing the browser sent or received holds the value.
  for (const call of joined.calls) assert.ok(!(await call.text()).includes(MODEL_KEY));
  assert.ok(!serialise(outcome).includes(MODEL_KEY));
});

test('a streamed response reaches a vendor SDK chunk by chunk through the relay (E10)', async () => {
  const joined = await join(() => ({ status: 200, headers: [{ name: 'content-type', value: 'text/event-stream' }], body: ['data: one\n\n', 'data: two\n\n'] }));
  const records: EgressRecord[] = [];
  const proxied = joined.proxy.fetchFor(CODER, caller, (record) => records.push(record));
  const response = await proxied('https://api.model.example/v1/messages', { method: 'POST', body: '{}', headers: { 'x-api-key': 'placeholder' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(await response.text(), 'data: one\n\ndata: two\n\n');
  assert.equal(records.length, 1);
  assert.equal(records[0]?.disposition.kind, 'Sent');
});

test("E3: through the relay, a fetch that asks for redirect: 'manual' is answered with the redirect, and one that does not has it followed", async () => {
  const joined = await join((sent) => (sent.url === 'https://docs.example.com/a' ? { status: 308, headers: [{ name: 'location', value: '/b' }] } : { status: 200, body: 'landed' }));
  const records: EgressRecord[] = [];
  const proxied = joined.proxy.fetchFor(CODER, caller, (record) => records.push(record));
  const manual = await proxied('https://docs.example.com/a', { redirect: 'manual' });
  assert.equal(manual.status, 308);
  assert.equal(manual.headers.get('location'), '/b');
  await manual.body?.cancel();
  assert.deepEqual(joined.fake.sent.map((sent) => sent.url), ['https://docs.example.com/a']);
  const followed = await proxied('https://docs.example.com/a');
  assert.equal(await followed.text(), 'landed');
  assert.deepEqual(joined.fake.sent.map((sent) => sent.url), ['https://docs.example.com/a', 'https://docs.example.com/a', 'https://docs.example.com/b']);
});

test('the relay denies what its own rules do not allow, whatever rules the browser holds (E2)', async () => {
  // The browser's copy of the configuration has been widened; the relay's has not.
  const widened = parameters({ rules: [...parameters().rules, { ...parameters().rules[0]!, id: 'anything', path: { kind: 'Prefix', prefix: '/' } }] });
  const joined = await join(() => ({ status: 200, body: 'never sent' }), { clientParameters: widened });
  const outcome = await joined.proxy.request(request('GET', 'https://api.github.com/user'), never);
  assert.equal(outcome.kind, 'Denied');
  assert.ok(outcome.kind === 'Denied' && outcome.denial.kind === 'NoRule');
  assert.equal(joined.fake.sent.length, 0);
  assert.deepEqual(outcome.records[0]?.rule, { kind: 'NoRule' });

  const proxied = joined.proxy.fetchFor(CODER, caller, () => undefined);
  await assert.rejects(proxied('https://elsewhere.example/'), EgressDeniedError);
});

test('a call cannot bring rules, bindings or secrets of its own: the call has no place for them', async () => {
  const joined = await join(() => ({ status: 200, body: 'ok' }));
  const call = relayCall.encode({ version: RELAY_PROTOCOL_VERSION, usage: NO_USAGE, handedOut: [], ask: { kind: 'Egress', request: request('GET', 'https://evil.example/'), redirects: 'Follow' } });
  const withRules = JSON.stringify({ ...JSON.parse(call), rules: [{ id: 'all', roles: ['coder'], host: 'evil.example', methods: ['GET'], pathPrefix: '/' }], parameters: { rules: [] } });
  const response = await joined.handler(new Request(`${RELAY}${RELAY_PATH}`, { method: 'POST', headers: { origin: APP, authorization: `bEaReR  ${TOKEN}` }, body: withRules }));
  const answer = await response.text();
  // Either the call is refused for what it carries, or it is answered by the relay's own rules: never sent.
  assert.ok(response.status === 400 || answer.includes('"NoRule"'), answer);
  assert.equal(joined.fake.sent.length, 0);
});

test('a caller without the token is refused, and the request is still in the log (E8)', async () => {
  const joined = await join(() => ({ status: 200, body: 'never sent' }), { token: 'not-the-token-not-the-token-not-the-token' });
  const outcome = await joined.proxy.request(request('POST', 'https://api.model.example/v1/messages', { body: '{}' }), never);
  assert.equal(outcome.kind, 'TransportFailed');
  assert.ok(outcome.kind === 'TransportFailed' && outcome.detail.includes('(401)'), serialise(outcome));
  assert.equal(joined.fake.sent.length, 0);
  assert.equal(outcome.records.length, 1);
  assert.deepEqual(outcome.records[0]?.rule, { kind: 'Matched', id: 'model' });
  assert.equal(outcome.records[0]?.disposition.kind, 'TransportFailed');
});

test('a page of another origin is refused and is given no cross-origin headers', async () => {
  const joined = await join(() => ({ status: 200, body: 'never sent' }), { origin: 'https://elsewhere.example' });
  const outcome = await joined.proxy.request(request('POST', 'https://api.model.example/v1/messages', { body: '{}' }), never);
  assert.ok(outcome.kind === 'TransportFailed' && outcome.detail.includes('(403)'));
  assert.equal(joined.fake.sent.length, 0);

  const call = (origin: string | undefined, method: string): Promise<Response> =>
    joined.handler(new Request(`${RELAY}${RELAY_PATH}`, { method, headers: { ...(origin === undefined ? {} : { origin }), authorization: `Bearer ${TOKEN}`, 'access-control-request-method': 'POST' } }));
  for (const origin of ['https://elsewhere.example', 'https://app.example.evil.test', 'null', undefined]) {
    for (const method of ['OPTIONS', 'POST']) {
      const response = await call(origin, method);
      assert.equal(response.status, 403, `${String(origin)} ${method}`);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
  }
  const preflight = await call(APP, 'OPTIONS');
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), APP);
  // `traceparent` carries the page's trace to the relay (OB2): a header it reads, never one it forwards.
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'authorization, content-type, traceparent');
});

test('a call that is too large, or one too many at once, is refused before anything is sent', async () => {
  const small = await join(() => ({ status: 200, body: 'never sent' }), { relay: { maxRequestBytes: 200 } });
  const large = await small.proxy.request(request('POST', 'https://api.model.example/v1/messages', { body: 'x'.repeat(1000) }), never);
  assert.ok(large.kind === 'TransportFailed' && large.detail.includes('(413)'));
  assert.equal(small.fake.sent.length, 0);

  let release: () => void = () => undefined;
  const held = new ReadableStream<Uint8Array>({
    start(controller) {
      release = () => controller.close();
    },
  });
  let asked = 0;
  const one = await join(() => (asked++ === 0 ? { status: 200, body: held } : { status: 200, body: 'ok' }), { relay: { maxConcurrent: 1 } });
  const proxied = one.proxy.fetchFor(CODER, caller, () => undefined);
  const first = await proxied('https://api.model.example/v1/messages', { method: 'POST', body: '{}' });
  const second = await one.proxy.request(request('POST', 'https://api.model.example/v1/messages', { body: '{}' }), never);
  assert.ok(second.kind === 'TransportFailed' && second.detail.includes('(429)'), serialise(second));
  release();
  assert.equal(await first.text(), '');
  const third = await one.proxy.request(request('POST', 'https://api.model.example/v1/messages', { body: '{}' }), never);
  assert.equal(third.kind, 'Responded');
});

test('the budgets are the relay\'s, held against what the session has used so far (E9)', async () => {
  const tight = { perSession: budget(2, 10_000_000, 1_000_000), perRole: [{ role: CODER, budget: budget(2, 10_000_000, 1_000_000) }] };
  const fake = fakeTransport(() => ({ status: 200, body: 'ok' }));
  const handler = await relayHandler({ parameters: parameters({ budgets: tight }), secrets, transport: fake.transport, mint: noMint, appOrigin: APP, token: TOKEN, maxRequestBytes: 1_000_000, maxConcurrent: 4, observe: UNOBSERVED });
  const proxy = relayEgressProxy({
    relay: RELAY,
    token: () => TOKEN,
    fetch: (input, init) => {
      const call = new Request(input, init);
      call.headers.set('origin', APP);
      return handler(call);
    },
    parameters: parameters(),
    // A reopened session: one request is already in its log.
    initialUsage: { session: { requests: 1, bytes: 100, spend: 0 }, perRole: [{ role: CODER, usage: { requests: 1, bytes: 100, spend: 0 } }] },
    handedOut: [],
    now: () => 0,
    traceparent: () => none,
  });
  const first = await proxy.request(request('GET', 'https://docs.example.com/a'), never);
  assert.equal(first.kind, 'Responded');
  assert.equal(proxy.usage().session.requests, 2);
  const second = await proxy.request(request('GET', 'https://docs.example.com/b'), never);
  assert.ok(second.kind === 'Denied' && second.denial.kind === 'BudgetExceeded', serialise(second));
  assert.equal(fake.sent.length, 1);
});

test('E9: through the relay, a request that was sent counts against the budgets however it ended; repeated oversized responses use them up', async () => {
  const tight = { perSession: budget(2, 10_000_000, 1_000_000), perRole: [{ role: CODER, budget: budget(2, 10_000_000, 1_000_000) }] };
  const fake = fakeTransport(() => ({ status: 200, body: 'x'.repeat(64) }));
  const handler = await relayHandler({ parameters: parameters({ budgets: tight, maxResponseBytes: count(16) }), secrets, transport: fake.transport, mint: noMint, appOrigin: APP, token: TOKEN, maxRequestBytes: 1_000_000, maxConcurrent: 4, observe: UNOBSERVED });
  const proxy = relayEgressProxy({
    relay: RELAY,
    token: () => TOKEN,
    fetch: (input, init) => {
      const call = new Request(input, init);
      call.headers.set('origin', APP);
      return handler(call);
    },
    parameters: parameters(),
    initialUsage: NO_USAGE,
    handedOut: [],
    now: () => 0,
    traceparent: () => none,
  });
  for (const url of ['https://docs.example.com/a', 'https://docs.example.com/b']) {
    const outcome = await proxy.request(request('GET', url), never);
    assert.ok(outcome.kind === 'Denied' && outcome.denial.kind === 'ResponseTooLarge', serialise(outcome));
  }
  assert.equal(fake.sent.length, 2);
  assert.equal(proxy.usage().session.requests, 2, 'both were sent, and the relay charged both');
  const third = await proxy.request(request('GET', 'https://docs.example.com/c'), never);
  assert.ok(third.kind === 'Denied' && third.denial.kind === 'BudgetExceeded', serialise(third));
  assert.equal(fake.sent.length, 2, 'the third is not sent');
});

/** A client joined to a relay over a connection that `connect` may cut. */
async function joinOver(transport: Transport, connect: (answer: Response) => Response): Promise<EgressProxy> {
  const handler = await relayHandler({ parameters: parameters(), secrets, transport, mint: noMint, appOrigin: APP, token: TOKEN, maxRequestBytes: 1_000_000, maxConcurrent: 4, observe: UNOBSERVED });
  return relayEgressProxy({
    relay: RELAY,
    token: () => TOKEN,
    fetch: async (input, init) => {
      const call = new Request(input, init);
      call.headers.set('origin', APP);
      return connect(await handler(call));
    },
    parameters: parameters(),
    initialUsage: NO_USAGE,
    handedOut: [],
    now: () => 0,
    traceparent: () => none,
  });
}

/** The relay's answer over a connection that fails once a frame of `kind` has come through it. */
function cutAfter(kind: string): (answer: Response) => Response {
  return (answer) => {
    const reader = answer.body!.getReader();
    const decoder = new TextDecoder();
    let seen = '';
    let cut = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (cut) {
          // Not waited for: the relay may still be waiting for its upstream.
          void reader.cancel().catch(() => undefined);
          controller.error(new TypeError('network error'));
          return;
        }
        const chunk = await reader.read();
        if (chunk.done) return controller.close();
        controller.enqueue(chunk.value);
        seen += decoder.decode(chunk.value, { stream: true });
        cut = seen.includes(`"kind":"${kind}"`);
      },
    });
    return new Response(body, { status: answer.status, headers: answer.headers });
  };
}

test('E8, E9: a response abandoned through the relay is recorded as sent and counted, as it is without the relay', async () => {
  const reply = (): Reply => ({ status: 200, body: ['x'.repeat(64), 'y'.repeat(64)] });
  const viaRelay = fakeTransport(reply);
  const relayed = await joinOver(viaRelay.transport, (answer) => answer);
  const direct = createEgressProxy({ parameters: parameters(), secrets, transport: fakeTransport(reply).transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });

  const recordsOf = async (proxy: EgressProxy): Promise<EgressRecord[]> => {
    const records: EgressRecord[] = [];
    const response = await proxy.fetchFor(CODER, caller, (record) => records.push(record))('https://docs.example.com/a');
    await response.body?.cancel();
    return records;
  };
  const relayedRecords = await recordsOf(relayed);
  const directRecords = await recordsOf(direct);

  assert.equal(viaRelay.sent.length, 1);
  assert.equal(relayedRecords.length, 1, serialise(relayedRecords));
  assert.deepEqual(relayedRecords[0]?.disposition, { kind: 'Sent', status: 200 });
  assert.ok((relayedRecords[0]?.requestBytes ?? 0) > 0);
  assert.deepEqual(relayedRecords, directRecords);
  assert.equal(relayed.usage().session.requests, 1);
  assert.deepEqual(relayed.usage(), direct.usage());
});

test('E8, E9: a hop whose relay connection ends in the middle of its body is recorded as sent and failed, and counted', async () => {
  const fake = fakeTransport(() => ({ status: 200, body: ['x'.repeat(64), 'y'.repeat(64), 'z'.repeat(64)] }));
  const proxy = await joinOver(fake.transport, cutAfter('Chunk'));
  const outcome = await proxy.request(request('GET', 'https://docs.example.com/a'), never);

  assert.ok(outcome.kind === 'TransportFailed' && outcome.detail.includes('the connection to the relay failed'), serialise(outcome));
  assert.equal(fake.sent.length, 1);
  assert.equal(outcome.records.length, 1, serialise(outcome.records));
  const record = outcome.records[0];
  assert.equal(record.disposition.kind, 'TransportFailed');
  assert.deepEqual(record.rule, { kind: 'Matched', id: 'docs' });
  assert.ok(record.requestBytes > 0);
  assert.ok(record.responseBytes >= 64, `the bytes of the chunk that came through are counted: ${record.responseBytes}`);
  assert.deepEqual(proxy.usage().session, { requests: 1, bytes: record.requestBytes + record.responseBytes, spend: 0 });
});

test('E8, E9: a hop whose relay connection ends before the upstream answered is recorded as sent and counted', async () => {
  const sent: TransportRequest[] = [];
  // An upstream that never answers.
  const silent: Transport = (sending) => {
    sent.push(sending);
    return new Promise(() => undefined);
  };
  const proxy = await joinOver(silent, cutAfter('Sending'));
  const outcome = await proxy.request(request('POST', 'https://api.model.example/v1/messages', { body: '{}' }), never);

  assert.ok(outcome.kind === 'TransportFailed', serialise(outcome));
  assert.equal(sent.length, 1);
  assert.equal(outcome.records.length, 1, serialise(outcome.records));
  assert.deepEqual(outcome.records[0].secret, { kind: 'Attached', id: 'model-key' });
  assert.ok(outcome.records[0].requestBytes > 0);
  assert.equal(proxy.usage().session.requests, 1);
});

test('a relay that cannot be reached, or answers with something else, leaves a record and a failure', async () => {
  const unreachable = relayEgressProxy({ relay: RELAY, token: () => TOKEN, fetch: () => Promise.reject(new TypeError('Failed to fetch')), parameters: parameters(), initialUsage: NO_USAGE, handedOut: [], now: () => 0, traceparent: () => none });
  const lost = await unreachable.request(request('GET', 'https://docs.example.com/a'), never);
  assert.ok(lost.kind === 'TransportFailed' && lost.detail.includes('could not be reached'));
  assert.equal(lost.records.length, 1);

  const garbled = relayEgressProxy({ relay: RELAY, token: () => TOKEN, fetch: () => Promise.resolve(new Response('<html>not the relay</html>\n', { status: 200 })), parameters: parameters(), initialUsage: NO_USAGE, handedOut: [], now: () => 0, traceparent: () => none });
  const odd = await garbled.request(request('GET', 'https://docs.example.com/a'), never);
  assert.ok(odd.kind === 'TransportFailed' && odd.detail.includes('not its protocol'), serialise(odd));
  assert.equal(odd.records.length, 1);
  assert.equal(garbled.usage().session.requests, 0);
});

test('the relay does not start with a short token or without bounds', async () => {
  const base = { parameters: parameters(), secrets, transport: fakeTransport(() => ({ status: 200 })).transport, mint: noMint, appOrigin: APP, token: TOKEN, maxRequestBytes: 1000, maxConcurrent: 1, observe: UNOBSERVED };
  await assert.rejects(relayHandler({ ...base, token: 'short' }), /at least 32/);
  await assert.rejects(relayHandler({ ...base, maxRequestBytes: 0 }), /largest call/);
  await assert.rejects(relayHandler({ ...base, maxConcurrent: 0 }), /one call/);
});

test('a call whose URL is not in the normal form the rules are judged on is refused before anything is sent (E2, 24.4)', async () => {
  // A token holder states the URL as parts, not as text the relay parses. A path the
  // transport would resolve differently from the rules, or a query or path that would
  // read as something else once joined, must not reach the transport with the key.
  const joined = await join(() => ({ status: 200, body: 'never sent' }));
  const crafted = [
    { path: '/repos/acme/app/../../other/private', query: '' },
    { path: '/repos/acme/app/./x', query: '' },
    { path: '/repos/acme/app//x', query: '' },
    { path: '/repos/acme/app/%2e%2e/%2e%2e/other', query: '' },
    { path: '/repos/acme/app/..%3B/..%3B/other', query: '' },
    { path: '/repos/acme/app/x\\..\\..\\other', query: '' },
    { path: '/repos/acme/app/x y', query: '' },
    { path: '/repos/acme/app/x?y', query: '' },
    { path: '/repos/acme/app/x', query: 'a#b' },
  ];
  for (const url of crafted) {
    const base = request('GET', 'https://api.github.com/repos/acme/app/x');
    const call = relayCall.encode({ version: RELAY_PROTOCOL_VERSION, usage: NO_USAGE, handedOut: [], ask: { kind: 'Egress', request: { ...base, url: { ...base.url, ...url } }, redirects: 'Follow' } });
    const response = await joined.handler(new Request(`${RELAY}${RELAY_PATH}`, { method: 'POST', headers: { origin: APP, authorization: `Bearer ${TOKEN}` }, body: call }));
    const answer = await response.text();
    assert.ok(response.status === 400 || answer.includes('"MalformedUrl"'), `${JSON.stringify(url)}: ${answer}`);
  }
  assert.deepEqual(joined.fake.sent.map((sent) => sent.url), []);
});
