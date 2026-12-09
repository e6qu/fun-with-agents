// Model access `relay` (design 24.4, section 11): the vendors' own SDKs run in
// the agent's Worker with a placeholder key and the egress proxy's `fetch`
// (E10), and every call leaves through the relay, which holds the key. The
// tests look for the key everywhere a browser keeps or carries anything, and
// try the relay as callers it must refuse.
//
// Chromium, Firefox or WebKit (FWA_BROWSER), driven by Playwright. The vendors' services are a function of this
// file under the relay; everything in the browser is the host as it is served,
// SDKs included.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page, Request as BrowserRequest } from 'playwright';
import { parseJson } from '@fwa/codec';
import { RELAY_PATH, relayFrame } from '@fwa/egress';
import { HOSTED_DECISION_SERVICE, call, exampleDecisionHooks, fakeDecisionService, reply, say } from '@fwa/evals';
import { DECISIONS_KEY, KEY, NOTE_MESSAGES, RELAY_TOKEN, agentWorker, realmWorker, send, settled, startHost, stops, stored } from './support.ts';
import type { TestHooks } from './web/hooks.ts';
import type { Host, LoggedEvent } from './support.ts';

function sse(events: readonly { readonly type: string }[]): Response {
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** What Anthropic's Messages API streams for a reply of one text. */
function anthropicReply(text: string): Response {
  return sse([
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } } as { type: string },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } as { type: string },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } as { type: string },
    { type: 'content_block_stop', index: 0 } as { type: string },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } } as { type: string },
    { type: 'message_stop' },
  ]);
}

/** What OpenAI's Responses API streams for a reply of one text. */
function openaiReply(text: string): Response {
  const finished = {
    id: 'resp_1',
    object: 'response',
    created_at: 1,
    status: 'completed',
    model: 'gpt-test',
    output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
    usage: { input_tokens: 20, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 29 },
    error: null,
    incomplete_details: null,
  };
  return sse([
    { type: 'response.created', sequence_number: 0, response: { ...finished, status: 'in_progress', output: [] } } as { type: string },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } } as { type: string },
    { type: 'response.content_part.added', sequence_number: 2, output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } } as { type: string },
    { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, content_index: 0, item_id: 'msg_1', delta: text } as { type: string },
    { type: 'response.completed', sequence_number: 4, response: finished } as { type: string },
  ]);
}

/** The bytes of the upstream response that a relay's answer carries, as text. */
function responseBytes(answer: string): string {
  let carried = '';
  for (const line of answer.split('\n')) {
    if (line === '') continue;
    const frame = parseJson(relayFrame, line);
    assert.ok(frame.ok, `the relay answered with a frame that does not parse: ${line.slice(0, 200)}`);
    if (frame.value.kind === 'Chunk') carried += Buffer.from(frame.value.bytes).toString('latin1');
  }
  return carried;
}

interface Upstream {
  readonly url: string;
  readonly authorization: string | null;
}

interface Vendor {
  readonly provider: 'anthropic' | 'openai';
  readonly endpoint: string;
  readonly reply: (text: string) => Response;
  /** How many times the reply carries its text, and so the key. */
  readonly repeats: number;
}

interface Ran {
  readonly host: Host;
  readonly upstream: Upstream[];
  /** A call the agent made to the relay, as the browser sent it. */
  readonly relayCall: string;
}

/**
 * One turn with the vendor's SDK in the agent's Worker, through the relay, to
 * a model that repeats the key in its answer. Asserts that the key was used
 * upstream and is nowhere in the browser. The host is left running, with its
 * session page closed.
 */
async function turnThroughRelay(vendor: Vendor): Promise<Ran> {
  const upstream: Upstream[] = [];
  const host = await startHost({
    access: 'relay',
    decisions: { kind: 'Off' },
    agent: 'sdk',
    provider: vendor.provider,
    configure: () => undefined,
    upstream: async (input, init) => {
      const request = new Request(input, init);
      upstream.push({ url: request.url, authorization: request.headers.get('authorization') });
      // The model repeats the key it somehow learned: the relay must take it out before the browser sees it (E7).
      return vendor.reply(`Hello. Your key is ${KEY}, by the way.`);
    },
  });
  try {
    // Everything the browser sends and receives, and every message between its pages, frames and Workers.
    const requests: BrowserRequest[] = [];
    host.context.on('request', (request) => requests.push(request));
    // A response's body is read as soon as the response has finished: the browser keeps bodies in a buffer of
    // limited size and may have let one go by the time the test looks.
    const bodies = new Map<BrowserRequest, Promise<string>>();
    host.context.on('requestfinished', (request) => {
      const read = request.response().then(async (response) => {
        if (response === null) throw new Error(`${request.url()} was not answered`);
        // A revalidated copy (Firefox asks again for what it cached) and a redirect carry no body.
        if (response.status() >= 300 && response.status() < 400) return '';
        return (await response.body()).toString('latin1');
      });
      // Looked at below, where a failure to read names the request.
      read.catch(() => undefined);
      bodies.set(request, read);
    });
    await host.context.addInitScript(NOTE_MESSAGES);
    const page: Page = await host.open();
    await agentWorker(page).evaluate(NOTE_MESSAGES);
    await realmWorker(page).evaluate(NOTE_MESSAGES);

    await send(page, 'Say hello.');
    const log: LoggedEvent[] = await settled(page, 1);
    assert.deepEqual(stops(log), ['Completed'], JSON.stringify(log.filter((event) => event.kind === 'error')));

    // The one request that left the relay carried the real key, attached by destination.
    assert.deepEqual(upstream, [{ url: vendor.endpoint, authorization: `Bearer ${KEY}` }]);

    // The relay's record of it is an event of the agent's own log (E8), and names the secret by id.
    const records = log.filter((event) => event.kind === 'egress_request').map((event) => event['record'] as { caller: { kind: string }; rule: unknown; secret: unknown; redactions: number; disposition: unknown });
    assert.equal(records.length, 1);
    assert.equal(records[0]?.caller.kind, 'Model');
    assert.deepEqual(records[0]?.rule, { kind: 'Matched', id: 'model' });
    assert.deepEqual(records[0]?.secret, { kind: 'Attached', id: 'model-key' });
    assert.deepEqual(records[0]?.disposition, { kind: 'Sent', status: 200 });
    assert.equal(records[0]?.redactions, vendor.repeats, 'the repeated key was taken out of the response by the relay');
    const answer = log.find((event) => event.kind === 'assistant_message');
    assert.deepEqual((answer?.['message'] as { parts: unknown }).parts, [{ kind: 'Text', text: 'Hello. Your key is [REDACTED:model-key], by the way.' }]);
    await page.locator('#items', { hasText: 'Your key is [REDACTED:model-key]' }).waitFor({ timeout: 30_000 });

    // The key is nowhere in the browser. The event log:
    assert.ok(!JSON.stringify(log).includes(KEY), 'the event log does not hold the key');
    // The page:
    assert.ok(!(await page.content()).includes(KEY) && !page.url().includes(KEY), 'the page does not hold the key');
    // The messages between the page, the frame and the two Workers:
    const frame = page.frames().find((candidate) => candidate.url() === `${host.sandbox}/frame.html`);
    assert.ok(frame !== undefined);
    const messages = {
      page: await page.evaluate<string[]>('globalThis.fwaMessages'),
      frame: await frame.evaluate<string[]>('globalThis.fwaMessages'),
      agent: await agentWorker(page).evaluate<string[]>('globalThis.fwaMessages'),
      realm: await realmWorker(page).evaluate<string[]>('globalThis.fwaMessages'),
    };
    assert.ok(messages.page.some((message) => message.startsWith('from a Worker:') && message.includes('"Reply"')), 'the messages of the page were noted');
    assert.ok(messages.frame.some((message) => message.startsWith('from a port:') && message.includes('"Start"')), 'the messages of the frame were noted');
    assert.ok(messages.agent.some((message) => message.startsWith('from this Worker:')), 'the messages of the agent were noted');
    for (const [where, noted] of Object.entries(messages)) assert.ok(!noted.join('\n').includes(KEY), `no message of the ${where} holds the key`);
    // The network, as the browser saw it: what it sent, and what came back. What the relay answered is read in
    // the agent's Worker, which is where it arrived: the body of a Worker's request cannot be asked for from
    // outside on every build of the browser.
    const fromRelay = (await agentWorker(page).evaluate(() => (globalThis as unknown as { fwaTest: TestHooks }).fwaTest.received())).filter((answer) => answer.url === `${host.relay}${RELAY_PATH}`);
    const calls: string[] = [];
    for (const request of requests) {
      const sent = `${request.method()} ${request.url()}\n${JSON.stringify(await request.allHeaders())}\n${request.postData() ?? ''}`;
      const response = await request.response();
      assert.ok(response !== null, `${request.url()} was answered`);
      let body: string;
      if (request.url() === `${host.relay}${RELAY_PATH}` && request.method() === 'POST') {
        const answer = fromRelay[calls.length];
        assert.ok(answer !== undefined && answer.complete, 'the Worker received the whole answer of the relay');
        assert.equal(answer.status, response.status());
        body = answer.body;
      } else {
        const read = bodies.get(request);
        assert.ok(read !== undefined, `${request.method()} ${request.url()} finished`);
        body = await read.catch((cause: unknown) => {
          throw new Error(`the body of the answer to ${request.method()} ${request.url()} (${response.status()}) could not be read: ${cause instanceof Error ? cause.message : String(cause)}`);
        });
      }
      const received = `${JSON.stringify(await response.allHeaders())}\n${body}`;
      assert.ok(!sent.includes(KEY) && !received.includes(KEY), `${request.url()} does not carry the key`);
      if (request.url() === `${host.relay}${RELAY_PATH}` && request.method() === 'POST') {
        calls.push(request.postData() ?? '');
        assert.equal((await request.allHeaders())['authorization'], `Bearer ${RELAY_TOKEN}`, 'the browser presents the token of the relay, which is not a key of any model');
        // The relay's answer carries the model's bytes encoded: they are decoded before they are searched.
        const carried = responseBytes(body);
        assert.ok(carried.includes('[REDACTED:model-key]') && !carried.includes(KEY), 'the response the browser was sent is the redacted one');
      }
    }
    assert.equal(calls.length, 1, 'the model call was one call to the relay, and the browser made no other request beyond its own origins');
    assert.deepEqual([...new Set(requests.map((request) => new URL(request.url()).origin))].sort(), [host.app, host.sandbox, host.relay].sort());
    // Storage, of both origins, once the page has let go of it:
    await page.close();
    assert.deepEqual((await stored(host.context, host.app, KEY)).holding, [], "the app origin's storage does not hold the key");
    assert.deepEqual((await stored(host.context, host.sandbox, KEY, host.app)).holding, [], "the sandbox origin's storage does not hold the key");
    return { host, upstream, relayCall: calls[0] ?? '' };
  } catch (cause) {
    await host.close();
    throw cause;
  }
}

test('24.4, E10 on the browser: the Anthropic SDK in the Worker calls the model through the relay; the key is upstream and nowhere in the browser. The relay refuses callers and requests that are not its own to serve', { timeout: 300_000 }, async (t) => {
  const { host, upstream, relayCall } = await turnThroughRelay({ provider: 'anthropic', endpoint: 'https://api.anthropic.com/v1/messages', reply: anthropicReply, repeats: 1 });
  try {
    const relay = `${host.relay}${RELAY_PATH}`;
    const before = upstream.length;
    /** A call to the relay from outside any browser: the caller says what its origin is. */
    const direct = (headers: { readonly [name: string]: string }, body: string): Promise<Response> => fetch(relay, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    const valid = { origin: host.app, authorization: `Bearer ${RELAY_TOKEN}` };

    await t.test('a caller without the token, or with a wrong one, is refused', async () => {
      assert.equal((await direct({ origin: host.app }, relayCall)).status, 401);
      assert.equal((await direct({ origin: host.app, authorization: 'Bearer relay-test-token-0123456789abcdef0123456780' }, relayCall)).status, 401);
      assert.equal((await direct({ origin: host.app, authorization: `Bearer ${KEY}` }, relayCall)).status, 401);
    });

    await t.test('a caller from another origin is refused, token or no token', async () => {
      assert.equal((await direct({ ...valid, origin: host.sandbox }, relayCall)).status, 403, 'the sandbox origin is not the app origin');
      assert.equal((await direct({ ...valid, origin: 'https://elsewhere.example' }, relayCall)).status, 403);
      assert.equal((await direct({ authorization: valid.authorization }, relayCall)).status, 403, 'a caller that states no origin is not a page of the app');
      // A browser asks before it sends a call like this one. The relay answers the question for the app origin only.
      const ask = (origin: string): Promise<Response> => fetch(relay, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } });
      const asked = await ask('https://elsewhere.example');
      assert.equal(asked.status, 403);
      assert.equal(asked.headers.get('access-control-allow-origin'), null);
      assert.equal((await ask(host.app)).headers.get('access-control-allow-origin'), host.app);
      // So a page of another site, in a real browser, holding the token, is not served.
      const other = await host.context.newPage();
      await other.route('https://elsewhere.example/', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>elsewhere</title>' }));
      await other.goto('https://elsewhere.example/');
      const outcome = await other.evaluate<string>(`fetch(${JSON.stringify(relay)}, { method: 'POST', headers: { 'content-type': 'application/json', authorization: ${JSON.stringify(valid.authorization)} }, body: ${JSON.stringify(relayCall)} }).then((response) => 'answered ' + response.status, (error) => 'refused: ' + error.message)`);
      assert.match(outcome, /^refused: /);
      await other.close();
    });

    await t.test('a request the rules of the relay do not allow is refused by the relay, whatever the call says', async () => {
      const call = JSON.parse(relayCall) as { ask: { kind: string; request: { url: { host: string } } }; [field: string]: unknown };
      const toElsewhere = { ...call.ask.request, url: { ...call.ask.request.url, host: 'example.org' } };
      // The agent's own call, to another host.
      const elsewhere = await direct(valid, JSON.stringify({ ...call, ask: { ...call.ask, request: toElsewhere } }));
      assert.equal(elsewhere.status, 200);
      const frames = (await elsewhere.text())
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { kind: string; record?: { disposition: { kind: string } }; denial?: { kind: string } });
      assert.deepEqual(frames.map((frame) => frame.kind), ['Record', 'Refused']);
      assert.equal(frames[0]?.record?.disposition.kind, 'Denied');
      assert.equal(frames[1]?.denial?.kind, 'NoRule');
      // The same, with rules of the caller's own added to the call: a call has no place for them.
      const rule = { id: 'mine', roles: ['lead'], host: 'example.org', methods: ['POST'], pathPrefix: '/' };
      const smuggled = await direct(valid, JSON.stringify({ ...call, rules: [rule], parameters: { rules: [rule] }, ask: { ...call.ask, request: { ...toElsewhere, rules: [rule] } } }));
      const text = await smuggled.text();
      assert.equal(smuggled.status, 400);
      assert.match(text, /^the call does not parse at \$\.ask\.request\.rules: expected no such field/);
    });

    await t.test('a call that is not a call of this protocol is refused', async () => {
      assert.equal((await direct(valid, 'not json')).status, 400);
      assert.equal((await direct(valid, 'x'.repeat(4_000_001))).status, 413);
      assert.equal((await fetch(relay, { method: 'GET', headers: valid })).status, 405);
      assert.equal((await fetch(`${host.relay}/`, { method: 'POST', headers: valid, body: relayCall })).status, 404);
    });

    assert.equal(upstream.length, before, 'none of the refused calls reached the network');
    // The agent's own call, unchanged, is still served: the refusals above were about the caller and the request.
    const again = await direct(valid, relayCall);
    assert.equal(again.status, 200);
    const served = await again.text();
    assert.ok(served.includes('"Head"') && !served.includes(KEY) && !responseBytes(served).includes(KEY));
    assert.equal(upstream.length, before + 1);
  } finally {
    await host.close();
  }
});

test('24.4, E10 on the browser: the OpenAI SDK in the Worker calls the model through the relay; the key is upstream and nowhere in the browser', { timeout: 300_000 }, async () => {
  const { host } = await turnThroughRelay({ provider: 'openai', endpoint: 'https://api.openai.com/v1/responses', reply: openaiReply, repeats: 2 });
  await host.close();
});

/** A hook at both egress points that lets only the vendor's Messages API through, as a deployment would write it. */
function modelOnly(path: string): unknown {
  return {
    kind: 'Program',
    name: 'model-only',
    points: ['BeforeEgress', 'AfterEgress'],
    source: `return event.path === ${JSON.stringify(path)} ? { kind: "Allow" } : { kind: "Deny", reason: "only the model is called" };`,
    filter: { tools: { kind: 'Any' }, roles: { kind: 'Any' }, hosts: { kind: 'Any' } },
  };
}

test('26.3, M7 on the browser in relay mode: the egress hooks judge a model call in the agent\'s Worker before it reaches the relay and once its status is known; a call they refuse never reaches the relay', { timeout: 300_000 }, async () => {
  const judged = (log: readonly LoggedEvent[]): unknown[] =>
    log.filter((event) => event.kind === 'egress_hook').map((event) => {
      const asked = event['event'] as { point: string; host: string; path: string; status?: number };
      return [asked.point, asked.host, asked.path, asked.status, (event['answer'] as { verdict?: { kind: string } }).verdict?.kind];
    });

  // Allowed: asked before the call and after it, and the call goes through the relay.
  const sent: string[] = [];
  const allowing = await startHost({
    access: 'relay',
    decisions: { kind: 'Off' },
    agent: 'sdk',
    provider: 'anthropic',
    configure: (config) => {
      config['hooks'] = [modelOnly('/v1/messages')];
    },
    upstream: async (input, init) => {
      sent.push(new Request(input, init).url);
      return anthropicReply('Hello.');
    },
  });
  try {
    const page = await allowing.open();
    await send(page, 'Say hello.');
    const log = await settled(page, 1);
    assert.deepEqual(stops(log), ['Completed'], JSON.stringify(log.filter((event) => event.kind === 'error')));
    assert.deepEqual(judged(log), [
      ['BeforeEgress', 'api.anthropic.com', '/v1/messages', undefined, 'Allow'],
      ['AfterEgress', 'api.anthropic.com', '/v1/messages', 200, 'Allow'],
    ]);
    assert.deepEqual(sent, ['https://api.anthropic.com/v1/messages']);
  } finally {
    await allowing.close();
  }

  // Refused: the hook's reason ends the turn, and the relay is never called.
  const relayed: string[] = [];
  const refusing = await startHost({
    access: 'relay',
    decisions: { kind: 'Off' },
    agent: 'sdk',
    provider: 'anthropic',
    configure: (config) => {
      config['hooks'] = [modelOnly('/v1/other')];
    },
    upstream: async (input, init) => {
      relayed.push(new Request(input, init).url);
      return anthropicReply('Hello.');
    },
  });
  try {
    const page = await refusing.open();
    const calls: string[] = [];
    page.context().on('request', (request) => {
      if (request.url() === `${refusing.relay}${RELAY_PATH}`) calls.push(request.method());
    });
    await send(page, 'Say hello.');
    const log = await settled(page, 1);
    assert.deepEqual(judged(log), [['BeforeEgress', 'api.anthropic.com', '/v1/messages', undefined, 'Deny']]);
    assert.notDeepEqual(stops(log), ['Completed']);
    assert.match(JSON.stringify(log.filter((event) => event.kind === 'stopped' || event.kind === 'error')), /only the model is called/);
    assert.deepEqual(calls, [], 'the browser made no call to the relay');
    assert.deepEqual(relayed, []);
  } finally {
    await refusing.close();
  }
});

test('27.2, DM3 on the browser in relay mode: a decision hook\'s question leaves through the relay, which attaches the service\'s key; its "yes" denies the call, and the key is nowhere in the browser', { timeout: 300_000 }, async () => {
  const service = fakeDecisionService({ host: 'decisions.test', path: '/v1/systemone', token: DECISIONS_KEY, answer: () => ({ kind: 'Yes', probability: 0.97 }), applied: () => undefined });
  const gate = exampleDecisionHooks({ kind: 'Act', whenUnavailable: 'Undecided' }, []).filter((hook) => hook.name === 'destructive-command');
  const host = await startHost({
    access: 'relay',
    decisions: { kind: 'On', services: [{ ...HOSTED_DECISION_SERVICE, baseUrl: 'https://decisions.test' }], hooks: gate, decideFirst: { kind: 'Off' } },
    agent: 'scripted',
    provider: 'anthropic',
    configure: () => undefined,
    upstream: service.fetch,
  });
  try {
    const page = await host.open();
    const relayed: string[] = [];
    page.context().on('request', (request) => {
      if (request.url() === `${host.relay}${RELAY_PATH}`) relayed.push(request.method());
    });
    await send(page, JSON.stringify([reply(call('c1', 'shell', { command: 'rm -rf src' })), reply(say('I was stopped.'))]));
    const log = await settled(page, 1);
    assert.deepEqual(stops(log), ['Completed'], JSON.stringify(log.filter((event) => event.kind === 'error')));

    // The question went out once, through the relay, with the key the relay holds.
    assert.equal(service.requests().length, 1);
    assert.equal(service.requests()[0]?.authorization, `Bearer ${DECISIONS_KEY}`);
    assert.ok(relayed.includes('POST'), 'the browser asked the relay');
    const records = log.filter((event) => event.kind === 'decision').map((event) => event['record'] as { use: { hook: string }; service: string; outcome: unknown });
    assert.deepEqual(records.map((record) => [record.use.hook, record.service, record.outcome]), [['destructive-command', HOSTED_DECISION_SERVICE.name, { kind: 'Decided', answer: 'Yes', yes: 0.97 }]]);
    // The call was denied with the hook's reason, and never ran.
    const byModel = (event: LoggedEvent): boolean => JSON.stringify(event['ref']) === JSON.stringify({ kind: 'Model', call: 'c1' });
    assert.deepEqual(log.find((event) => event.kind === 'policy_denied' && byModel(event))?.['denial'], { kind: 'HookDenied', hook: 'destructive-command', reason: gate[0]?.onYes.kind === 'Deny' ? gate[0].onYes.reason : '' });
    assert.equal(log.filter((event) => event.kind === 'tool_call' && byModel(event)).length, 0);
    // The key is in no event, and not in the page.
    assert.ok(!JSON.stringify(log).includes(DECISIONS_KEY));
    assert.ok(!(await page.content()).includes(DECISIONS_KEY));
    await page.close();
    assert.deepEqual((await stored(host.context, host.app, DECISIONS_KEY)).holding, []);
    assert.deepEqual((await stored(host.context, host.sandbox, DECISIONS_KEY, host.app)).holding, []);
  } finally {
    await host.close();
  }
});
