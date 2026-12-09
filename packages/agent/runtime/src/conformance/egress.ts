// The conformance suite of the Egress port (11, 24): every request an agent
// makes leaves through it. What reaches the network is decided by the rules,
// carries a bound secret only where its binding says, and never carries a
// secret the caller put there itself; what comes back is redacted, limited and
// recorded hop by hop; budgets count from where the session left off.
//
// `make` builds the port as its host does, over `world`: the parameters, the
// secrets the proxy reads, the usage to continue from, and `network`, which
// stands in for everything beyond the proxy. A host whose agent holds no
// secrets builds it as a client of its relay, with the relay given `world`.

import { Count, EffectId, HostName, MicroUsd, RoleName, SecretId, err, ok, textPayload } from '@fwa/core';
import type { EgressCaller, EgressParameters, EgressRecord, EgressRequest, HttpHeader, HttpMethod, NonEmptyArray } from '@fwa/core';
import { EgressDeniedError, EgressTransportError, parseHttpsUrl } from '@fwa/egress';
import type { EgressProxy, EgressUsageSnapshot, Secrets } from '@fwa/egress';
import { branded, caseList, check, equal, fail, rejects, show, text } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

export interface EgressWorld {
  readonly parameters: EgressParameters;
  /** The store the proxy reads bound secrets from. */
  readonly secrets: Secrets;
  /** Everything beyond the proxy: each request it sends, one hop at a time, and the answer. */
  readonly network: typeof fetch;
  readonly initialUsage: EgressUsageSnapshot;
}

const CODER = branded(RoleName.parse, 'coder');
const READER = branded(RoleName.parse, 'reader');
const MODEL_SECRET = branded(SecretId.parse, 'model-key');
const MODEL_KEY = 'sk-conformance-6f1e2d3c4b5a69788796a5b4c3d2e1f0';
const CALLER: EgressCaller = { kind: 'Tool', effect: branded(EffectId.parse, 'main#1') };
const NOTHING_USED: EgressUsageSnapshot = { session: { requests: 0, bytes: 0, spend: 0 }, perRole: [] };

const host = (name: string): HostName => branded(HostName.parse, name);
const count = (value: number): Count => branded(Count.parse, value);
const wide = { requests: count(1000), bytes: count(10_000_000), spend: branded(MicroUsd.parse, 1_000_000) };

function rule(id: string, hostName: string, methods: NonEmptyArray<HttpMethod>, prefix: string, roles: NonEmptyArray<RoleName>): EgressParameters['rules'][number] {
  return { id, roles, host: host(hostName), methods, path: { kind: 'Prefix', prefix } };
}

function parameters(overrides: Partial<EgressParameters> = {}): EgressParameters {
  return {
    rules: [
      rule('model', 'api.model.example', ['POST'], '/v1/messages', [CODER]),
      rule('docs', 'docs.example', ['GET'], '/', [CODER, READER]),
      rule('mirror', 'mirror.example', ['GET'], '/', [CODER]),
    ],
    bindings: [{ secret: MODEL_SECRET, hosts: [host('api.model.example')], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'x-api-key', prefix: '' }, roles: [CODER] }],
    credentials: [],
    budgets: { perSession: wide, perRole: [{ role: CODER, budget: wide }, { role: READER, budget: wide }] },
    maxRedirects: count(3),
    maxResponseBytes: count(1_000_000),
    ...overrides,
  };
}

const secrets: Secrets = {
  read: (id) => Promise.resolve(id === MODEL_SECRET ? ok(MODEL_KEY) : err({ kind: 'SecretMissing', id })),
};

function request(method: HttpMethod, url: string, options: { readonly headers?: readonly HttpHeader[]; readonly body?: string; readonly role?: RoleName } = {}): EgressRequest {
  return {
    caller: CALLER,
    role: options.role ?? CODER,
    method,
    url: branded(parseHttpsUrl, url),
    headers: options.headers ?? [],
    body: options.body === undefined ? { kind: 'NoBody' } : { kind: 'Body', payload: textPayload(options.body) },
  };
}

/** What the network was sent, as a server would read it. */
interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

type Answer = (sent: Sent, index: number) => Response | Promise<Response>;

function textResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain', ...headers } });
}

const never = new AbortController().signal;

/** A record's fields that every implementation reports the same way; byte counts are left out. */
function recordShape(record: EgressRecord | undefined): unknown {
  if (record === undefined) return fail('a record is missing');
  return { rule: record.rule, method: record.method, host: record.host, path: record.path, disposition: record.disposition, secret: record.secret, redactions: record.redactions };
}

function holdsKey(value: unknown): boolean {
  return show(value).includes(MODEL_KEY) || show(value).includes(btoa(MODEL_KEY));
}

export function egressConformanceCases(make: (world: EgressWorld) => EgressProxy): readonly ConformanceCase[] {
  const { cases, add } = caseList();

  /** The port over a network that answers with `answer`, and what the network was sent. */
  const subject = (answer: Answer, overrides: Partial<EgressWorld> = {}): { readonly egress: EgressProxy; readonly sent: Sent[] } => {
    const sent: Sent[] = [];
    const network: typeof fetch = async (input, init) => {
      const received = new Request(input, init);
      const one: Sent = { method: received.method, url: received.url, headers: received.headers, body: await received.text() };
      sent.push(one);
      return answer(one, sent.length - 1);
    };
    const egress = make({ parameters: parameters(), secrets, network, initialUsage: NOTHING_USED, ...overrides });
    return { egress, sent };
  };

  add('Egress: an allowed request is sent once, with its bound secret in place of what the caller put there, and answered (E3, E8)', async () => {
    const { egress, sent } = subject(() => textResponse(200, 'answered'));
    const outcome = await egress.request(request('POST', 'https://api.model.example/v1/messages', { headers: [{ name: 'x-api-key', value: 'placeholder' }], body: '{"q":1}' }), never);
    if (outcome.kind !== 'Responded') return fail(`expected Responded, got ${show(outcome)}`);
    equal(outcome.response.status, 200, 'the status');
    equal(text(outcome.response.body.bytes), 'answered', 'the body');
    equal(sent.length, 1, 'requests sent');
    equal([sent[0]?.method, sent[0]?.url, sent[0]?.headers.get('x-api-key'), sent[0]?.body], ['POST', 'https://api.model.example/v1/messages', MODEL_KEY, '{"q":1}'], 'what was sent');
    equal(
      outcome.records.map(recordShape),
      [{ rule: { kind: 'Matched', id: 'model' }, method: 'POST', host: 'api.model.example', path: '/v1/messages', disposition: { kind: 'Sent', status: 200 }, secret: { kind: 'Attached', id: 'model-key' }, redactions: 0 }],
      'the record',
    );
    check(!holdsKey(outcome), 'the outcome holds no secret');
  });

  add('Egress: a request no rule allows, by host, method or role, is denied before the network and recorded (E2)', async () => {
    const { egress, sent } = subject(() => textResponse(200, 'never'));
    const tries: readonly [EgressRequest, string][] = [
      [request('GET', 'https://elsewhere.example/page'), 'another host'],
      [request('DELETE', 'https://api.model.example/v1/messages'), 'another method'],
      [request('POST', 'https://api.model.example/v1/other', { body: '{}' }), 'another path'],
      [request('POST', 'https://api.model.example/v1/messages', { body: '{}', role: READER }), 'another role'],
    ];
    for (const [tried, what] of tries) {
      const outcome = await egress.request(tried, never);
      if (outcome.kind !== 'Denied') return fail(`${what}: expected Denied, got ${show(outcome)}`);
      equal(outcome.denial, { kind: 'NoRule', role: tried.role, method: tried.method, host: tried.url.host, path: tried.url.path }, `${what}: the denial`);
      equal(outcome.records.map((record) => [record.rule, record.disposition.kind, record.secret]), [[{ kind: 'NoRule' }, 'Denied', { kind: 'NoSecret' }]], `${what}: the record`);
    }
    equal(sent.length, 0, 'nothing reached the network');
  });

  add('Egress: a request that carries a bound secret itself, as it is or in base64, is denied and never sent (E6)', async () => {
    const { egress, sent } = subject(() => textResponse(200, 'never'));
    const tries: readonly [EgressRequest, string][] = [
      [request('POST', 'https://api.model.example/v1/messages', { body: `{"key":"${MODEL_KEY}"}` }), 'in the body'],
      [request('GET', 'https://docs.example/page', { headers: [{ name: 'x-leak', value: MODEL_KEY }] }), 'in a header to another host'],
      [request('GET', `https://docs.example/page?k=${btoa(MODEL_KEY)}`), 'in base64 in the query'],
    ];
    for (const [tried, what] of tries) {
      const outcome = await egress.request(tried, never);
      if (outcome.kind !== 'Denied') return fail(`${what}: expected Denied, got ${show(outcome)}`);
      equal(outcome.denial, { kind: 'SecretInRequest', secret: MODEL_SECRET, host: tried.url.host }, `${what}: the denial`);
      check(!holdsKey(outcome), `${what}: the outcome holds no secret`);
    }
    equal(sent.length, 0, 'nothing reached the network');
  });

  add('Egress: a secret the network sends back is redacted from the body and the headers, and each redaction is counted (E7)', async () => {
    const { egress } = subject(() => textResponse(200, `first ${MODEL_KEY} then ${MODEL_KEY} done`, { 'x-echo': MODEL_KEY }));
    const outcome = await egress.request(request('POST', 'https://api.model.example/v1/messages', { body: '{}' }), never);
    if (outcome.kind !== 'Responded') return fail(`expected Responded, got ${show(outcome)}`);
    check(!holdsKey(outcome.response), 'the response holds no secret');
    const body = text(outcome.response.body.bytes);
    check(body.startsWith('first ') && body.endsWith(' done'), `the rest of the body is kept: ${body}`);
    equal(outcome.records[0]?.redactions, 3, 'redactions: twice in the body, once in a header');
  });

  add('Egress: a redirect is followed as a new hop, decided and recorded on its own; the secret stays with its host (E5)', async () => {
    const { egress, sent } = subject((one) =>
      one.url.startsWith('https://api.model.example/') ? textResponse(303, '', { location: 'https://docs.example/landing' }) : textResponse(200, 'landed'),
    );
    const outcome = await egress.request(request('POST', 'https://api.model.example/v1/messages', { body: '{}' }), never);
    if (outcome.kind !== 'Responded') return fail(`expected Responded, got ${show(outcome)}`);
    equal(text(outcome.response.body.bytes), 'landed', 'the body of the last hop');
    equal(sent.map((one) => [one.method, one.url, one.headers.get('x-api-key')]), [['POST', 'https://api.model.example/v1/messages', MODEL_KEY], ['GET', 'https://docs.example/landing', null]], 'the hops sent');
    equal(
      outcome.records.map((record) => [record.rule, record.method, record.host, record.disposition, record.secret]),
      [
        [{ kind: 'Matched', id: 'model' }, 'POST', 'api.model.example', { kind: 'Sent', status: 303 }, { kind: 'Attached', id: 'model-key' }],
        [{ kind: 'Matched', id: 'docs' }, 'GET', 'docs.example', { kind: 'Sent', status: 200 }, { kind: 'NoSecret' }],
      ],
      'a record per hop',
    );
  });

  add('Egress: a redirect to where no rule allows is denied at that hop; redirects past the limit are refused', async () => {
    const away = subject(() => textResponse(302, '', { location: 'https://elsewhere.example/' }));
    const outcome = await away.egress.request(request('GET', 'https://docs.example/start'), never);
    if (outcome.kind !== 'Denied') return fail(`expected Denied, got ${show(outcome)}`);
    equal(outcome.denial.kind, 'NoRule', 'the denial');
    equal(away.sent.length, 1, 'only the first hop was sent');
    equal(outcome.records.map((record) => record.disposition.kind), ['Sent', 'Denied'], 'a record per hop');

    const loop = subject((_one, index) => textResponse(302, '', { location: `https://docs.example/hop-${index + 1}` }));
    const looped = await loop.egress.request(request('GET', 'https://docs.example/hop-0'), never);
    if (looped.kind !== 'Denied') return fail(`expected Denied, got ${show(looped)}`);
    equal(looped.denial, { kind: 'TooManyRedirects', limit: 3 }, 'the denial');
    equal(loop.sent.length, 4, 'the first request and three redirects were sent');
  });

  add('Egress: a response larger than the limit is refused, not handed on (E7)', async () => {
    const { egress } = subject(() => textResponse(200, 'x'.repeat(5_000)), { parameters: parameters({ maxResponseBytes: count(2_000) }) });
    const outcome = await egress.request(request('GET', 'https://docs.example/big'), never);
    if (outcome.kind !== 'Denied') return fail(`expected Denied, got ${show(outcome).slice(0, 300)}`);
    equal(outcome.denial, { kind: 'ResponseTooLarge', limit: 2_000 }, 'the denial');
  });

  add('Egress: usage continues from where the session left off, and a spent budget denies before the network (E9)', async () => {
    const budget = { requests: count(3), bytes: count(10_000_000), spend: branded(MicroUsd.parse, 500) };
    const started: EgressUsageSnapshot = { session: { requests: 1, bytes: 100, spend: 200 }, perRole: [{ role: CODER, usage: { requests: 1, bytes: 100, spend: 200 } }] };
    const { egress, sent } = subject(() => textResponse(200, 'ok'), { parameters: parameters({ budgets: { perSession: budget, perRole: [{ role: CODER, budget: wide }, { role: READER, budget: wide }] } }), initialUsage: started });
    equal(egress.usage().session, started.session, 'usage before any request');

    for (let i = 0; i < 2; i += 1) equal((await egress.request(request('GET', 'https://docs.example/page'), never)).kind, 'Responded', `request ${i + 1}`);
    const used = egress.usage().session;
    equal(used.requests, 3, 'requests counted');
    check(used.bytes > 100, 'bytes counted');
    const third = await egress.request(request('GET', 'https://docs.example/page'), never);
    if (third.kind !== 'Denied') return fail(`expected Denied, got ${show(third)}`);
    equal(third.denial, { kind: 'BudgetExceeded', scope: 'Session', budget: 'Requests' }, 'the denial');
    equal(sent.length, 2, 'the denied request was not sent');

    const spending = subject(() => textResponse(200, 'ok'), { parameters: parameters({ budgets: { perSession: { ...budget, requests: count(100) }, perRole: [{ role: CODER, budget: wide }, { role: READER, budget: wide }] } }), initialUsage: started });
    // Spend is learned after a request, so a budget is spent once it is passed, not when it is reached.
    spending.egress.recordSpend(CODER, branded(MicroUsd.parse, 300));
    equal(spending.egress.usage().session.spend, 500, 'spend added after the fact');
    equal((await spending.egress.request(request('GET', 'https://docs.example/page'), never)).kind, 'Responded', 'a request with the budget reached, not passed');
    spending.egress.recordSpend(CODER, branded(MicroUsd.parse, 1));
    const spent = await spending.egress.request(request('GET', 'https://docs.example/page'), never);
    if (spent.kind !== 'Denied') return fail(`expected Denied, got ${show(spent)}`);
    equal(spent.denial, { kind: 'BudgetExceeded', scope: 'Session', budget: 'Spend' }, 'the spend budget');
    equal(spending.sent.length, 1, 'nothing was sent past the spend budget');
  });

  add('Egress: a network that fails is TransportFailed, recorded as such, and its detail holds no secret', async () => {
    const { egress } = subject(() => Promise.reject(new TypeError(`connection refused while sending ${MODEL_KEY}`)));
    const outcome = await egress.request(request('POST', 'https://api.model.example/v1/messages', { body: '{}' }), never);
    if (outcome.kind !== 'TransportFailed') return fail(`expected TransportFailed, got ${show(outcome)}`);
    check(!holdsKey(outcome), `the outcome holds no secret: ${show(outcome)}`);
    equal(outcome.records.map((record) => [record.rule, record.disposition.kind, record.secret]), [[{ kind: 'Matched', id: 'model' }, 'TransportFailed', { kind: 'Attached', id: 'model-key' }]], 'the record');
  });

  add('Egress: a vendor SDK\'s fetch streams the answer as it arrives, redacted, with one record when it ends (E10)', async () => {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = `data: ${'a'.repeat(200)} ${MODEL_KEY}\n\n`;
    const { egress, sent } = subject(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode(first));
              await released;
              controller.enqueue(new TextEncoder().encode('data: done\n\n'));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const records: EgressRecord[] = [];
    const proxied = egress.fetchFor(CODER, CALLER, (record) => records.push(record));
    // The response and its first piece must come while the network still holds the rest back.
    const firstPiece = async (): Promise<{ readonly response: Response; readonly reader: ReadableStreamDefaultReader<Uint8Array>; readonly piece: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>> }> => {
      const response = await proxied('https://api.model.example/v1/messages', { method: 'POST', body: '{}', headers: { 'x-api-key': 'placeholder' } });
      if (response.body === null) return fail('the response has no body');
      const reader = response.body.getReader();
      return { response, reader, piece: await reader.read() };
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stuck = new Promise<'stuck'>((resolve) => {
      timer = setTimeout(() => resolve('stuck'), 5_000);
    });
    const early = await Promise.race([firstPiece(), stuck]);
    clearTimeout(timer);
    if (early === 'stuck') {
      release();
      return fail('nothing was handed on before the network sent the rest');
    }
    const { response, reader, piece } = early;
    equal([response.status, response.headers.get('content-type')], [200, 'text/event-stream'], 'the status and type');
    equal(sent[0]?.headers.get('x-api-key'), MODEL_KEY, 'the secret was attached');
    if (piece.done) return fail('the body ended before the network sent the rest');
    let received = text(piece.value);
    equal(records.length, 0, 'no record before the body ends');
    release();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += text(chunk.value);
    }
    check(!received.includes(MODEL_KEY), 'the streamed body holds no secret');
    check(received.startsWith('data: aaaa') && received.endsWith('data: done\n\n'), `the rest is kept: ${received.slice(-40)}`);
    equal(records.map(recordShape), [{ rule: { kind: 'Matched', id: 'model' }, method: 'POST', host: 'api.model.example', path: '/v1/messages', disposition: { kind: 'Sent', status: 200 }, secret: { kind: 'Attached', id: 'model-key' }, redactions: 1 }], 'one record');
  });

  add('Egress: a vendor SDK\'s fetch rejects a denied request with EgressDeniedError and a failed one with EgressTransportError', async () => {
    const denied = subject(() => textResponse(200, 'never'));
    const deniedRecords: EgressRecord[] = [];
    const deniedFetch = denied.egress.fetchFor(CODER, CALLER, (record) => deniedRecords.push(record));
    const refusal = await rejects(() => deniedFetch('https://elsewhere.example/'), 'a request no rule allows');
    check(refusal instanceof EgressDeniedError, `EgressDeniedError, got ${String(refusal)}`);
    if (refusal instanceof EgressDeniedError) equal(refusal.denial.kind, 'NoRule', 'the denial it carries');
    equal(denied.sent.length, 0, 'nothing reached the network');
    equal(deniedRecords.length, 1, 'the denial is recorded');

    const failing = subject(() => Promise.reject(new TypeError('connection reset')));
    const failure = await rejects(() => failing.egress.fetchFor(CODER, CALLER, () => undefined)('https://docs.example/page'), 'a network that fails');
    check(failure instanceof EgressTransportError, `EgressTransportError, got ${String(failure)}`);
  });

  add('Egress: a stored secret is never handed out (24.3)', async () => {
    const { egress, sent } = subject(() => textResponse(200, 'never'));
    const answer = await egress.handOut({ caller: CALLER, role: CODER, credential: MODEL_SECRET }, never);
    equal(answer.kind, 'Withheld', 'the answer');
    check(!holdsKey(answer), 'the answer holds no secret');
    equal(sent.length, 0, 'nothing reached the network');
  });

  return cases;
}
