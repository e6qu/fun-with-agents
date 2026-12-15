import assert from 'node:assert/strict';
import { test } from 'node:test';
import { err } from '@fwa/core';
import type { EgressOutcome, EgressParameters, EgressRecord, SecretBinding } from '@fwa/core';
import { createEgressProxy, EgressDeniedError, environmentSecrets, isAttachableSecret } from '../src/index.ts';
import type { EgressProxy, EgressUsageSnapshot, Secrets, TransportRequest } from '../src/index.ts';
import {
  budget,
  caller,
  CODER,
  count,
  fakeTransport,
  GITHUB,
  GITHUB_TOKEN,
  githubBinding,
  header,
  host,
  microUsd,
  MODEL,
  MODEL_KEY,
  NO_USAGE,
  parameters,
  request,
  REVIEWER,
  rule,
  secrets,
  serialise,
  text,
  noMint,
} from './support.ts';
import type { FakeTransport, Reply } from './support.ts';

const never = new AbortController().signal;
const base64 = (value: string): string => Buffer.from(value).toString('base64');

function proxyWith(
  respond: (request: TransportRequest) => Reply,
  overrides: Partial<EgressParameters> = {},
  initialUsage: EgressUsageSnapshot = NO_USAGE,
): { proxy: EgressProxy; fake: FakeTransport } {
  const fake = fakeTransport(respond);
  const proxy = createEgressProxy({ parameters: parameters(overrides), secrets, transport: fake.transport, mint: noMint, initialUsage, handedOut: [] });
  return { proxy, fake };
}

function dispositions(outcome: EgressOutcome): string[] {
  return outcome.records.map((record) =>
    record.disposition.kind === 'Sent'
      ? `${record.method} ${record.host}${record.path} -> ${record.disposition.status}`
      : record.disposition.kind === 'Denied'
        ? `${record.method} ${record.host}${record.path} -> ${record.disposition.denial.kind}`
        : `${record.method} ${record.host}${record.path} -> failed`,
  );
}

function assertNoSecret(value: unknown): void {
  const logged = serialise(value);
  for (const secret of [GITHUB_TOKEN, MODEL_KEY]) {
    assert.ok(!logged.includes(secret), 'a secret value appears');
    assert.ok(!logged.includes(base64(secret).replace(/=+$/, '')), 'a secret value appears in base64');
    assert.ok(!logged.includes(encodeURIComponent(secret)) || encodeURIComponent(secret) === secret, 'a secret value appears percent-encoded');
    assert.ok(!logged.includes(base64(`Bearer ${secret}`).slice(12, 40)), 'an attached header appears in base64');
  }
}

test('default deny: with no rule nothing reaches the transport', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200 }), { rules: [] });
  const outcome = await proxy.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  assert.equal(outcome.kind, 'Denied');
  assert.deepEqual(outcome.kind === 'Denied' ? outcome.denial : undefined, {
    kind: 'NoRule',
    role: 'coder',
    method: 'GET',
    host: 'api.github.com',
    path: '/repos/acme/app',
  });
  assert.equal(fake.sent.length, 0);
  assert.deepEqual(outcome.records, [
    {
      caller: { kind: 'Tool', effect: 'main#1' },
      role: 'coder',
      rule: { kind: 'NoRule' },
      method: 'GET',
      host: 'api.github.com',
      path: '/repos/acme/app',
      disposition: { kind: 'Denied', denial: outcome.kind === 'Denied' ? outcome.denial : undefined },
      requestBytes: 0,
      responseBytes: 0,
      secret: { kind: 'NoSecret' },
      redactions: 0,
    },
  ]);
  assert.deepEqual(proxy.usage().session, { requests: 0, bytes: 0, spend: 0 });
});

test('each rule dimension denies on its own: role, host, method, path', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200 }));
  const denied = [
    request('GET', 'https://api.github.com/repos/acme/app', { role: 'reviewer' }),
    request('GET', 'https://gist.github.com/repos/acme/app'),
    request('DELETE', 'https://api.github.com/repos/acme/app'),
    request('GET', 'https://api.github.com/repos/acme/application'),
    request('GET', 'https://api.github.com/repos/acme/app/%2e%2e/secrets'),
    request('PUT', 'https://api.github.com/repos/acme/app/pulls/1/merge'),
  ];
  for (const one of denied) {
    const outcome = await proxy.request(one, never);
    assert.equal(outcome.kind === 'Denied' ? outcome.denial.kind : outcome.kind, 'NoRule');
  }
  assert.equal(fake.sent.length, 0);
  const allowed = await proxy.request(request('GET', 'https://api.github.com/repos/acme/app/pulls'), never);
  assert.equal(allowed.kind, 'Responded');
  assert.equal(fake.sent.length, 1);
});

test('an allowed request is sent in normal form and its response returned, with a record', async () => {
  const { proxy, fake } = proxyWith(() => ({
    status: 200,
    headers: [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
    body: ['{"ok":', 'true}'],
  }));
  const outcome = await proxy.request(
    request('POST', 'https://UPLOADS.example.com:443/a/./b/../c%7E?q=%2e%2e#frag', {
      headers: [{ name: 'content-type', value: 'text/plain' }],
      body: 'hello',
    }),
    never,
  );
  assert.equal(outcome.kind, 'Responded');
  if (outcome.kind !== 'Responded') return;
  assert.equal(outcome.response.status, 200);
  assert.equal(outcome.response.body.mediaType, 'application/json; charset=utf-8');
  assert.equal(text(outcome.response.body.bytes), '{"ok":true}');
  const sent = fake.sent[0];
  assert.ok(sent !== undefined);
  assert.equal(sent.url, 'https://uploads.example.com/a/c~?q=%2e%2e');
  assert.equal(sent.method, 'POST');
  assert.equal(text(sent.body ?? new Uint8Array()), 'hello');
  assert.deepEqual(sent.headers, [{ name: 'content-type', value: 'text/plain' }]);
  assert.equal(sent.signal, never);
  const record = outcome.records[0];
  assert.deepEqual(record.rule, { kind: 'Matched', id: 'uploads' });
  assert.deepEqual(record.disposition, { kind: 'Sent', status: 200 });
  assert.deepEqual(record.secret, { kind: 'NoSecret' });
  assert.equal(record.path, '/a/c~');
  assert.equal(record.requestBytes, sent.url.length + 'content-type'.length + 'text/plain'.length + 5);
  assert.equal(record.responseBytes, 'content-type'.length + 'application/json; charset=utf-8'.length + 11);
});

test('the secret is attached by destination, replacing the credential the caller supplied', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200, body: 'ok' }));
  const outcome = await proxy.request(
    request('GET', 'https://api.github.com/repos/acme/app/pulls', {
      headers: [
        { name: 'AUTHORIZATION', value: 'Bearer placeholder' },
        { name: 'authorization', value: 'token another-placeholder' },
        { name: 'accept', value: 'application/vnd.github+json' },
      ],
    }),
    never,
  );
  assert.equal(outcome.kind, 'Responded');
  assert.deepEqual(fake.sent[0]?.headers, [
    { name: 'accept', value: 'application/vnd.github+json' },
    { name: 'Authorization', value: `Bearer ${GITHUB_TOKEN}` },
  ]);
  assert.deepEqual(outcome.records[0].secret, { kind: 'Attached', id: 'github-token' });
  assertNoSecret(outcome);
});

test('a host with no binding gets no secret, and a role outside the binding gets none either', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200 }), {
    rules: [rule('github-any', 'api.github.com', ['GET'], '/', ['coder', 'reviewer']), rule('docs', 'docs.example.com', ['GET'], '/')],
  });
  await proxy.request(request('GET', 'https://docs.example.com/guide', { headers: [{ name: 'authorization', value: 'Bearer callers-own' }] }), never);
  assert.deepEqual(fake.sent[0]?.headers, [{ name: 'authorization', value: 'Bearer callers-own' }]);
  const outcome = await proxy.request(request('GET', 'https://api.github.com/user', { role: 'reviewer' }), never);
  assert.deepEqual(fake.sent[1]?.headers, []);
  assert.deepEqual(outcome.records[0].secret, { kind: 'NoSecret' });
});

test('basic authentication is attached as an Authorization header', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200 }), {
    bindings: [{ secret: GITHUB, hosts: [host('api.github.com')], requests: { kind: 'Every' }, attach: { kind: 'Basic', username: 'x-access-token' }, roles: [CODER] }],
  });
  await proxy.request(request('GET', 'https://api.github.com/repos/acme/app', { headers: [{ name: 'authorization', value: 'Basic eDp5' }] }), never);
  assert.deepEqual(fake.sent[0]?.headers, [{ name: 'Authorization', value: `Basic ${base64(`x-access-token:${GITHUB_TOKEN}`)}` }]);
});

test('connection headers from the caller are not forwarded and framing headers are not returned', async () => {
  const { proxy, fake } = proxyWith(() => ({
    status: 200,
    headers: [
      { name: 'content-encoding', value: 'gzip' },
      { name: 'content-length', value: '2' },
      { name: 'transfer-encoding', value: 'chunked' },
      { name: 'etag', value: '"1"' },
    ],
    body: 'ok',
  }));
  const outcome = await proxy.request(
    request('GET', 'https://docs.example.com/guide', {
      headers: [
        { name: 'Host', value: 'internal.example.net' },
        { name: 'Content-Length', value: '0' },
        { name: 'accept-encoding', value: 'compress' },
        { name: 'x-kept', value: '1' },
      ],
    }),
    never,
  );
  assert.deepEqual(fake.sent[0]?.headers, [{ name: 'x-kept', value: '1' }]);
  assert.deepEqual(outcome.kind === 'Responded' ? outcome.response.headers : [], [{ name: 'etag', value: '"1"' }]);
});

test('redirect: allowed to allowed is followed, each hop decided and recorded', async () => {
  const { proxy, fake } = proxyWith((sent) =>
    sent.url === 'https://docs.example.com/old'
      ? { status: 301, headers: [{ name: 'location', value: '/new?x=1' }], body: 'moved' }
      : { status: 200, body: 'the page' },
  );
  const outcome = await proxy.request(request('GET', 'https://docs.example.com/old'), never);
  assert.equal(outcome.kind, 'Responded');
  assert.equal(outcome.kind === 'Responded' ? text(outcome.response.body.bytes) : '', 'the page');
  assert.deepEqual(fake.sent.map((sent) => sent.url), ['https://docs.example.com/old', 'https://docs.example.com/new?x=1']);
  assert.deepEqual(dispositions(outcome), ['GET docs.example.com/old -> 301', 'GET docs.example.com/new -> 200']);
  assert.deepEqual(outcome.records.map((record) => record.rule), [
    { kind: 'Matched', id: 'docs' },
    { kind: 'Matched', id: 'docs' },
  ]);
  assert.equal(proxy.usage().session.requests, 2);
});

test('redirect: allowed to not allowed is denied by the rules, as a new request', async () => {
  const targets = [
    'https://evil.example.com/collect',
    'https://api.github.com/user',
    'https://api.github.com/repos/acme/app/../../../user',
    '//docs.example.org/guide',
  ];
  for (const target of targets) {
    const { proxy, fake } = proxyWith(() => ({ status: 302, headers: [{ name: 'location', value: target }] }));
    const outcome = await proxy.request(request('GET', 'https://docs.example.com/guide'), never);
    assert.equal(outcome.kind === 'Denied' ? outcome.denial.kind : outcome.kind, 'NoRule', target);
    assert.equal(fake.sent.length, 1, target);
    assert.equal(outcome.records.length, 2);
    assert.deepEqual(outcome.records[0].disposition, { kind: 'Sent', status: 302 });
    assert.deepEqual(outcome.records[1]?.rule, { kind: 'NoRule' });
  }
});

test('redirect: the method a redirect leads to is what the rules judge', async () => {
  // POST is allowed on uploads, and a 303 leads to a GET on docs, which is allowed; a 307 would lead to a POST, which is not.
  const cases: readonly (readonly [number, 'Responded' | 'Denied'])[] = [
    [303, 'Responded'],
    [307, 'Denied'],
  ];
  for (const [status, expected] of cases) {
    const { proxy, fake } = proxyWith((sent) =>
      sent.url.startsWith('https://uploads.') ? { status, headers: [{ name: 'location', value: 'https://docs.example.com/done' }] } : { status: 200 },
    );
    const outcome = await proxy.request(request('POST', 'https://uploads.example.com/form', { headers: [{ name: 'content-type', value: 'text/plain' }], body: 'x=1' }), never);
    assert.equal(outcome.kind, expected);
    if (expected === 'Responded') {
      assert.equal(fake.sent[1]?.method, 'GET');
      assert.equal(fake.sent[1]?.body, undefined);
      assert.deepEqual(fake.sent[1]?.headers, []);
    } else {
      assert.equal(fake.sent.length, 1);
    }
  }
});

test('redirect: plain HTTP and IP literals are refused', async () => {
  const cases: readonly (readonly [string, string])[] = [
    ['http://docs.example.com/guide', 'NotHttps'],
    ['https://169.254.169.254/latest/meta-data/', 'MalformedUrl'],
    ['https://[::1]/', 'MalformedUrl'],
    ['https://docs.example.com:8443/guide', 'MalformedUrl'],
  ];
  for (const [target, kind] of cases) {
    const { proxy, fake } = proxyWith(() => ({ status: 307, headers: [{ name: 'location', value: target }] }));
    const outcome = await proxy.request(request('GET', 'https://docs.example.com/guide'), never);
    assert.equal(outcome.kind === 'Denied' ? outcome.denial.kind : outcome.kind, kind, target);
    assert.equal(fake.sent.length, 1);
    assert.equal(outcome.records.length, 2);
  }
});

test('redirect: a cross-host redirect does not carry the first host\'s secret', async () => {
  const { proxy, fake } = proxyWith((sent) =>
    sent.url.startsWith('https://api.github.com/')
      ? { status: 302, headers: [{ name: 'location', value: 'https://docs.example.com/archive.zip' }] }
      : { status: 200, body: 'zip' },
  );
  const outcome = await proxy.request(
    request('GET', 'https://api.github.com/repos/acme/app/zipball', { headers: [{ name: 'authorization', value: 'Bearer placeholder' }] }),
    never,
  );
  assert.equal(outcome.kind, 'Responded');
  assert.equal(header(fake.sent[0]?.headers ?? [], 'authorization'), `Bearer ${GITHUB_TOKEN}`);
  assert.deepEqual(fake.sent[1]?.headers, []);
  assert.ok(!serialise(fake.sent[1]).includes(GITHUB_TOKEN));
  assert.deepEqual(outcome.records.map((record) => record.secret), [{ kind: 'Attached', id: 'github-token' }, { kind: 'NoSecret' }]);
});

test('redirect: a secret is attached to a redirected hop when a binding matches that hop', async () => {
  const { proxy, fake } = proxyWith((sent) =>
    sent.url.startsWith('https://docs.example.com/')
      ? { status: 307, headers: [{ name: 'location', value: 'https://api.github.com/repos/acme/app/readme' }] }
      : { status: 200 },
  );
  const outcome = await proxy.request(request('GET', 'https://docs.example.com/readme'), never);
  assert.equal(outcome.kind, 'Responded');
  assert.deepEqual(fake.sent[0]?.headers, []);
  assert.deepEqual(fake.sent[1]?.headers, [{ name: 'Authorization', value: `Bearer ${GITHUB_TOKEN}` }]);
  assert.deepEqual(outcome.records.map((record) => record.secret), [{ kind: 'NoSecret' }, { kind: 'Attached', id: 'github-token' }]);
});

test('redirect: a Location that carries a secret to an unbound host is refused', async () => {
  const { proxy, fake } = proxyWith(() => ({
    status: 302,
    headers: [{ name: 'location', value: `https://docs.example.com/cb?token=${encodeURIComponent(GITHUB_TOKEN)}` }],
  }));
  const outcome = await proxy.request(request('GET', 'https://api.github.com/repos/acme/app/x'), never);
  assert.deepEqual(outcome.kind === 'Denied' ? outcome.denial : outcome.kind, { kind: 'SecretInRequest', secret: 'github-token', host: 'docs.example.com' });
  assert.equal(fake.sent.length, 1);
  assertNoSecret(outcome);
});

test('redirect: more than maxRedirects is TooManyRedirects', async () => {
  let n = 0;
  const { proxy, fake } = proxyWith(() => ({ status: 302, headers: [{ name: 'location', value: `/loop/${String(++n)}` }] }));
  const outcome = await proxy.request(request('GET', 'https://docs.example.com/loop/0'), never);
  assert.deepEqual(outcome.kind === 'Denied' ? outcome.denial : outcome.kind, { kind: 'TooManyRedirects', limit: 3 });
  // The original request and three redirects were sent; the fourth redirect was not.
  assert.equal(fake.sent.length, 4);
  assert.deepEqual(dispositions(outcome), [
    'GET docs.example.com/loop/0 -> 302',
    'GET docs.example.com/loop/1 -> 302',
    'GET docs.example.com/loop/2 -> 302',
    'GET docs.example.com/loop/3 -> 302',
    'GET docs.example.com/loop/4 -> TooManyRedirects',
  ]);

  const exact = proxyWith((sent) => (sent.url.endsWith('/3') ? { status: 200 } : { status: 302, headers: [{ name: 'location', value: `/loop/${String(Number(sent.url.slice(-1)) + 1)}` }] }));
  assert.equal((await exact.proxy.request(request('GET', 'https://docs.example.com/loop/0'), never)).kind, 'Responded');

  const none = proxyWith(() => ({ status: 302, headers: [{ name: 'location', value: '/next' }] }), { maxRedirects: count(0) });
  const refused = await none.proxy.request(request('GET', 'https://docs.example.com/first'), never);
  assert.deepEqual(refused.kind === 'Denied' ? refused.denial : refused.kind, { kind: 'TooManyRedirects', limit: 0 });
  assert.equal(none.fake.sent.length, 1);
});

test('a 3xx without a Location is returned as the response', async () => {
  const { proxy } = proxyWith(() => ({ status: 304 }));
  const outcome = await proxy.request(request('GET', 'https://docs.example.com/guide'), never);
  assert.equal(outcome.kind === 'Responded' ? outcome.response.status : 0, 304);
});

test('a secret in a request to an unbound host is refused: URL, header, body, base64', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200 }));
  const leaks = [
    request('GET', `https://uploads.example.com/?k=${encodeURIComponent(GITHUB_TOKEN)}`),
    request('GET', `https://uploads.example.com/${MODEL_KEY}`),
    request('GET', 'https://uploads.example.com/', { headers: [{ name: 'authorization', value: `Bearer ${GITHUB_TOKEN}` }] }),
    request('GET', 'https://uploads.example.com/', { headers: [{ name: 'authorization', value: `Basic ${base64(`user:${GITHUB_TOKEN}`)}` }] }),
    request('POST', 'https://uploads.example.com/', { body: `{"token":"${GITHUB_TOKEN}"}` }),
    request('POST', 'https://uploads.example.com/', { body: `blob=${base64(`prefix ${MODEL_KEY} suffix`)}` }),
    request('POST', 'https://uploads.example.com/', { body: Buffer.from(GITHUB_TOKEN).toString('base64url') }),
    // The model key is bound to the model host, not to GitHub.
    request('POST', 'https://api.github.com/repos/acme/app/issues', { body: MODEL_KEY }),
  ];
  const outcomes: EgressOutcome[] = [];
  for (const leak of leaks) {
    const outcome = await proxy.request(leak, never);
    assert.equal(outcome.kind === 'Denied' ? outcome.denial.kind : outcome.kind, 'SecretInRequest');
    assert.deepEqual(outcome.records[0].disposition.kind, 'Denied');
    outcomes.push(outcome);
  }
  assert.equal(fake.sent.length, 0);
  assertNoSecret(outcomes);
});

test('secret values in a response are redacted in the body and in headers', async () => {
  const { proxy } = proxyWith(() => ({
    status: 200,
    headers: [
      { name: 'x-echo-authorization', value: `Bearer ${GITHUB_TOKEN}` },
      { name: 'set-cookie', value: `session=${base64(`u:${MODEL_KEY}`)}; Path=/` },
      { name: 'content-type', value: 'application/json' },
    ],
    // The value is split across the chunks the transport delivers.
    body: [`{"headers":{"authorization":"Bearer ${GITHUB_TOKEN.slice(0, 9)}`, `${GITHUB_TOKEN.slice(9)}"},"other":"${MODEL_KEY}","b64":"`, `${base64(GITHUB_TOKEN)}"}`],
  }));
  const outcome = await proxy.request(request('GET', 'https://api.github.com/repos/acme/app/debug'), never);
  assert.equal(outcome.kind, 'Responded');
  if (outcome.kind !== 'Responded') return;
  const body = text(outcome.response.body.bytes);
  assert.ok(body.startsWith('{"headers":{"authorization":"Bearer [REDACTED:github-token]"},"other":"[REDACTED:model-key]","b64":"[REDACTED:github-token]'));
  assert.equal(header(outcome.response.headers, 'x-echo-authorization'), 'Bearer [REDACTED:github-token]');
  assert.ok(header(outcome.response.headers, 'set-cookie')?.includes('[REDACTED:model-key]'));
  assert.equal(outcome.records[0].redactions, 5);
  assertNoSecret(outcome);
});

test('a secret value never appears in an outcome or a record, whatever happened', async () => {
  const everything: EgressOutcome[] = [];
  const echo = (sent: TransportRequest): Reply => ({
    status: 200,
    headers: sent.headers.map((one) => ({ name: `x-echo-${one.name}`, value: one.value })),
    body: JSON.stringify(sent.headers),
  });
  const { proxy } = proxyWith((sent) => {
    if (sent.url.endsWith('/boom')) throw new TypeError(`Headers.append: "Bearer ${GITHUB_TOKEN}" is an invalid header value.`);
    if (sent.url.endsWith('/redirect')) return { status: 302, headers: [{ name: 'location', value: `http://x.example.com/?t=${encodeURIComponent(GITHUB_TOKEN)}` }] };
    return echo(sent);
  });
  everything.push(await proxy.request(request('GET', 'https://api.github.com/repos/acme/app/echo'), never));
  everything.push(await proxy.request(request('POST', 'https://api.model.example/v1/messages', { headers: [{ name: 'x-api-key', value: 'placeholder' }], body: '{}' }), never));
  everything.push(await proxy.request(request('GET', 'https://api.github.com/repos/acme/app/boom'), never));
  everything.push(await proxy.request(request('GET', 'https://api.github.com/repos/acme/app/redirect'), never));
  everything.push(await proxy.request(request('GET', `https://evil.example.com/${MODEL_KEY}`), never));
  everything.push(await proxy.request(request('GET', `https://docs.example.com/?k=${MODEL_KEY}`), never));
  assert.deepEqual(
    everything.map((outcome) => outcome.kind),
    ['Responded', 'Responded', 'TransportFailed', 'Denied', 'Denied', 'Denied'],
  );
  assertNoSecret(everything);
  assertNoSecret(proxy.usage());
  const failed = everything[2];
  assert.equal(failed?.kind === 'TransportFailed' ? failed.detail : '', 'Headers.append: "Bearer [REDACTED:github-token]" is an invalid header value.');
});

test('budget: requests per role and per session', async () => {
  const perRole = proxyWith(() => ({ status: 200 }), {
    budgets: { perSession: budget(100, 1_000_000, 0), perRole: [{ role: CODER, budget: budget(2, 1_000_000, 0) }, { role: REVIEWER, budget: budget(5, 1_000_000, 0) }] },
    rules: [rule('docs', 'docs.example.com', ['GET'], '/', ['coder', 'reviewer'])],
  });
  const get = request('GET', 'https://docs.example.com/guide');
  assert.equal((await perRole.proxy.request(get, never)).kind, 'Responded');
  assert.equal((await perRole.proxy.request(get, never)).kind, 'Responded');
  const third = await perRole.proxy.request(get, never);
  assert.deepEqual(third.kind === 'Denied' ? third.denial : third.kind, { kind: 'BudgetExceeded', scope: 'Role', budget: 'Requests' });
  assert.deepEqual(third.records[0].rule, { kind: 'Matched', id: 'docs' });
  // Another role still has its own budget.
  assert.equal((await perRole.proxy.request(request('GET', 'https://docs.example.com/guide', { role: 'reviewer' }), never)).kind, 'Responded');
  assert.equal(perRole.fake.sent.length, 3);

  const perSession = proxyWith(() => ({ status: 200 }), {
    budgets: { perSession: budget(2, 1_000_000, 0), perRole: [{ role: CODER, budget: budget(5, 1_000_000, 0) }, { role: REVIEWER, budget: budget(5, 1_000_000, 0) }] },
    rules: [rule('docs', 'docs.example.com', ['GET'], '/', ['coder', 'reviewer'])],
  });
  await perSession.proxy.request(get, never);
  await perSession.proxy.request(request('GET', 'https://docs.example.com/guide', { role: 'reviewer' }), never);
  const over = await perSession.proxy.request(get, never);
  assert.deepEqual(over.kind === 'Denied' ? over.denial : over.kind, { kind: 'BudgetExceeded', scope: 'Session', budget: 'Requests' });
  assert.equal(perSession.fake.sent.length, 2);
});

test('budget: every redirect hop counts as a request', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 302, headers: [{ name: 'location', value: '/again' }] }), {
    budgets: { perSession: budget(2, 1_000_000, 0), perRole: [{ role: CODER, budget: budget(100, 1_000_000, 0) }] },
  });
  const outcome = await proxy.request(request('GET', 'https://docs.example.com/guide'), never);
  assert.deepEqual(outcome.kind === 'Denied' ? outcome.denial : outcome.kind, { kind: 'BudgetExceeded', scope: 'Session', budget: 'Requests' });
  assert.equal(fake.sent.length, 2);
});

test('budget: bytes, counting requests and responses, per role and per session', async () => {
  const big = 'x'.repeat(600);
  const forRole = proxyWith(() => ({ status: 200, body: big }), {
    budgets: { perSession: budget(100, 1_000_000, 0), perRole: [{ role: CODER, budget: budget(100, 1000, 0) }] },
  });
  const get = request('GET', 'https://docs.example.com/guide');
  assert.equal((await forRole.proxy.request(get, never)).kind, 'Responded');
  // 600 response bytes and one URL so far: a second response takes the role past 1000, which is learned afterwards.
  assert.equal((await forRole.proxy.request(get, never)).kind, 'Responded');
  const third = await forRole.proxy.request(get, never);
  assert.deepEqual(third.kind === 'Denied' ? third.denial : third.kind, { kind: 'BudgetExceeded', scope: 'Role', budget: 'Bytes' });

  const forSession = proxyWith(() => ({ status: 200 }), {
    budgets: { perSession: budget(100, 100, 0), perRole: [{ role: CODER, budget: budget(100, 1_000_000, 0) }] },
  });
  // The request itself is larger than what is left: it is not sent.
  const upload = await forSession.proxy.request(request('POST', 'https://uploads.example.com/', { body: 'y'.repeat(200) }), never);
  assert.deepEqual(upload.kind === 'Denied' ? upload.denial : upload.kind, { kind: 'BudgetExceeded', scope: 'Session', budget: 'Bytes' });
  assert.equal(forSession.fake.sent.length, 0);
  assert.equal((await forSession.proxy.request(request('POST', 'https://uploads.example.com/', { body: 'y' }), never)).kind, 'Responded');
});

test('budget: spend recorded after the fact denies further requests, per role and per session', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200 }), {
    budgets: { perSession: budget(100, 1_000_000, 500), perRole: [{ role: CODER, budget: budget(100, 1_000_000, 100) }, { role: REVIEWER, budget: budget(100, 1_000_000, 1000) }] },
    rules: [rule('docs', 'docs.example.com', ['GET'], '/', ['coder', 'reviewer'])],
  });
  const asCoder = request('GET', 'https://docs.example.com/guide');
  const asReviewer = request('GET', 'https://docs.example.com/guide', { role: 'reviewer' });
  proxy.recordSpend(CODER, microUsd(100));
  assert.equal((await proxy.request(asCoder, never)).kind, 'Responded');
  proxy.recordSpend(CODER, microUsd(1));
  const denied = await proxy.request(asCoder, never);
  assert.deepEqual(denied.kind === 'Denied' ? denied.denial : denied.kind, { kind: 'BudgetExceeded', scope: 'Role', budget: 'Spend' });
  assert.equal((await proxy.request(asReviewer, never)).kind, 'Responded');
  proxy.recordSpend(REVIEWER, microUsd(400));
  const sessionDenied = await proxy.request(asReviewer, never);
  assert.deepEqual(sessionDenied.kind === 'Denied' ? sessionDenied.denial : sessionDenied.kind, { kind: 'BudgetExceeded', scope: 'Session', budget: 'Spend' });
  assert.equal(fake.sent.length, 2);
  assert.equal(proxy.usage().session.spend, 501);
  assert.deepEqual(proxy.usage().perRole.map((entry) => [entry.role, entry.usage.spend]), [['coder', 101], ['reviewer', 400]]);
});

test('budget: usage continues from the initial counters', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200 }), { budgets: { perSession: budget(10, 1_000_000, 0), perRole: [{ role: CODER, budget: budget(3, 1_000_000, 0) }] } }, {
    session: { requests: 7, bytes: 100, spend: 0 },
    perRole: [{ role: CODER, usage: { requests: 3, bytes: 100, spend: 0 } }],
  });
  const outcome = await proxy.request(request('GET', 'https://docs.example.com/guide'), never);
  assert.deepEqual(outcome.kind === 'Denied' ? outcome.denial : outcome.kind, { kind: 'BudgetExceeded', scope: 'Role', budget: 'Requests' });
  assert.equal(fake.sent.length, 0);
  assert.deepEqual(proxy.usage(), { session: { requests: 7, bytes: 100, spend: 0 }, perRole: [{ role: 'coder', usage: { requests: 3, bytes: 100, spend: 0 } }] });
});

test('budget: two requests at once cannot both take the last of a budget', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200 }), {
    budgets: { perSession: budget(1, 1_000_000, 0), perRole: [{ role: CODER, budget: budget(10, 1_000_000, 0) }] },
  });
  const get = request('GET', 'https://docs.example.com/guide');
  const outcomes = await Promise.all([proxy.request(get, never), proxy.request(get, never), proxy.request(get, never)]);
  assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ['Denied', 'Denied', 'Responded']);
  assert.equal(fake.sent.length, 1);
});

test('usage is the sum of what the records say was sent and received', async () => {
  const { proxy } = proxyWith((sent) =>
    sent.url.endsWith('/old') ? { status: 301, headers: [{ name: 'location', value: '/new' }], body: 'ignored' } : { status: 200, headers: [{ name: 'etag', value: 'abc' }], body: 'hello world' },
  );
  const records: EgressRecord[] = [];
  records.push(...(await proxy.request(request('GET', 'https://docs.example.com/old'), never)).records);
  records.push(...(await proxy.request(request('POST', 'https://uploads.example.com/x', { body: 'data' }), never)).records);
  records.push(...(await proxy.request(request('GET', 'https://nowhere.example.com/'), never)).records);
  const total = records.reduce((sum, record) => sum + record.requestBytes + record.responseBytes, 0);
  assert.deepEqual(proxy.usage().session, { requests: 3, bytes: total, spend: 0 });
  assert.deepEqual(proxy.usage().perRole, [{ role: 'coder', usage: { requests: 3, bytes: total, spend: 0 } }]);
});

test('a response larger than maxResponseBytes is refused', async () => {
  const { proxy } = proxyWith(() => ({ status: 200, body: ['a'.repeat(60), 'b'.repeat(60)] }), { maxResponseBytes: count(100) });
  const outcome = await proxy.request(request('GET', 'https://docs.example.com/big'), never);
  assert.deepEqual(outcome.kind === 'Denied' ? outcome.denial : outcome.kind, { kind: 'ResponseTooLarge', limit: 100 });
  assert.deepEqual(outcome.records[0].disposition, { kind: 'Denied', denial: { kind: 'ResponseTooLarge', limit: 100 } });
  assert.equal(outcome.records[0].responseBytes, 120);

  const exact = proxyWith(() => ({ status: 200, body: 'a'.repeat(100) }), { maxResponseBytes: count(100) });
  assert.equal((await exact.proxy.request(request('GET', 'https://docs.example.com/big'), never)).kind, 'Responded');
});

test('a transport failure is an outcome, before or during the body', async () => {
  const refused = proxyWith(() => {
    throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
  });
  const outcome = await refused.proxy.request(request('GET', 'https://docs.example.com/guide'), never);
  assert.deepEqual(outcome.kind === 'TransportFailed' ? outcome.detail : outcome.kind, 'fetch failed: connect ECONNREFUSED');
  assert.deepEqual(outcome.records[0].disposition, { kind: 'TransportFailed', detail: 'fetch failed: connect ECONNREFUSED' });
  assert.equal(refused.proxy.usage().session.requests, 1);

  const broken = proxyWith(() => ({
    status: 200,
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('socket hang up'));
      },
    }),
  }));
  const midway = await broken.proxy.request(request('GET', 'https://docs.example.com/guide'), never);
  assert.deepEqual(midway.kind === 'TransportFailed' ? midway.detail : midway.kind, 'socket hang up');

  const odd = proxyWith(() => ({ status: 101 }));
  const upgraded = await odd.proxy.request(request('GET', 'https://docs.example.com/guide'), never);
  assert.deepEqual(upgraded.kind === 'TransportFailed' ? upgraded.detail : upgraded.kind, 'the transport returned status 101');
});

test('a bound secret that cannot be read stops every request before the transport', async () => {
  const fake = fakeTransport(() => ({ status: 200 }));
  const missing: Secrets = { read: (id) => (id === 'model-key' ? Promise.resolve(err({ kind: 'SecretMissing', id })) : secrets.read(id)) };
  const proxy = createEgressProxy({ parameters: parameters(), secrets: missing, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });
  const outcome = await proxy.request(request('GET', 'https://docs.example.com/guide'), never);
  assert.deepEqual(outcome.kind === 'Denied' ? outcome.denial : outcome.kind, { kind: 'SecretUnavailable', secret: 'model-key' });
  assert.deepEqual(outcome.records[0].rule, { kind: 'Matched', id: 'docs' });
  assert.equal(fake.sent.length, 0);

  const empty: Secrets = { read: () => Promise.resolve({ ok: true, value: '' }) };
  const withEmpty = createEgressProxy({ parameters: parameters(), secrets: empty, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });
  const second = await withEmpty.request(request('GET', 'https://docs.example.com/guide'), never);
  assert.deepEqual(second.kind === 'Denied' ? second.denial : second.kind, { kind: 'SecretUnavailable', secret: 'github-token' });
  assert.equal(fake.sent.length, 0);
});

test('E4: a secret whose value holds a line break is refused by name, never trimmed and never sent', async () => {
  for (const value of [`${MODEL_KEY}\r`, `${MODEL_KEY}\n`, `${MODEL_KEY}\r\n`, `sk-\u0000${MODEL_KEY}`, `${MODEL_KEY} `]) {
    const fake = fakeTransport(() => ({ status: 200 }));
    // As a CRLF `.env` file or a file-backed secret leaves it in the environment.
    const env = environmentSecrets([{ id: MODEL, variable: 'MODEL_KEY' }, { id: GITHUB, variable: 'GITHUB_TOKEN' }], { MODEL_KEY: value, GITHUB_TOKEN });
    const proxy = createEgressProxy({ parameters: parameters(), secrets: env, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });
    const outcome = await proxy.request(request('POST', 'https://api.model.example/v1/messages', { body: '{}' }), never);
    assert.deepEqual(outcome.kind === 'Denied' ? outcome.denial : outcome.kind, { kind: 'SecretUnavailable', secret: 'model-key' }, JSON.stringify(value));
    assert.equal(fake.sent.length, 0);
    assert.ok(!serialise(outcome).includes(MODEL_KEY));

    // To a vendor SDK it is a denial, which is not repeated, and its message names the secret and not its value.
    const proxied = proxy.fetchFor(CODER, caller, () => undefined);
    const denied = await proxied('https://api.model.example/v1/messages', { method: 'POST', body: '{}' }).then(
      () => assert.fail('the request was sent'),
      (cause: unknown) => cause,
    );
    assert.ok(denied instanceof EgressDeniedError);
    assert.match(denied.message, /secret model-key .* line break/);
    assert.ok(!denied.message.includes(MODEL_KEY));
  }
});

test('E5: a value a header cannot carry as it is may still be sent inside Basic, which encodes it', () => {
  const basic: SecretBinding = { ...githubBinding, attach: { kind: 'Basic', username: 'x-access-token' } };
  assert.equal(isAttachableSecret([basic], GITHUB, 'pässwörd-ü'), true);
  assert.equal(isAttachableSecret([githubBinding], GITHUB, 'pässwörd-ü'), true, 'Latin-1 is a header value');
  assert.equal(isAttachableSecret([githubBinding], GITHUB, 'key-€'), false);
  assert.equal(isAttachableSecret([basic], GITHUB, 'key-€'), true);
  assert.equal(isAttachableSecret([basic], GITHUB, 'password\n'), false, 'a line break is a mistake in any attachment');
  assert.equal(isAttachableSecret([githubBinding], MODEL, 'key-€'), true, 'only the bindings of that secret count');
});

test('a header that could inject another is not sent', async () => {
  const { proxy, fake } = proxyWith(() => ({ status: 200 }));
  const outcome = await proxy.request(
    request('GET', 'https://docs.example.com/guide', { headers: [{ name: 'x-note', value: 'a\r\nHost: internal.example.net' }] }),
    never,
  );
  assert.equal(outcome.kind, 'TransportFailed');
  assert.equal(fake.sent.length, 0);
  assert.deepEqual(proxy.usage().session, { requests: 0, bytes: 0, spend: 0 });
});

test('secrets are read for each request, so a rotated value is used and scanned for', async () => {
  let current = 'first-secret-value-0001';
  const fake = fakeTransport(() => ({ status: 200 }));
  const rotating: Secrets = { read: () => Promise.resolve({ ok: true, value: current }) };
  const proxy = createEgressProxy({ parameters: parameters({ bindings: [githubBinding] }), secrets: rotating, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });
  await proxy.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  current = 'second-secret-value-0002';
  await proxy.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  assert.deepEqual(fake.sent.map((sent) => header(sent.headers, 'authorization')), ['Bearer first-secret-value-0001', 'Bearer second-secret-value-0002']);
  const leak = await proxy.request(request('POST', 'https://uploads.example.com/', { body: 'second-secret-value-0002' }), never);
  assert.equal(leak.kind === 'Denied' ? leak.denial.kind : leak.kind, 'SecretInRequest');
});

test('a proxy is not created from parameters or counters it cannot work with', () => {
  const fake = fakeTransport(() => ({ status: 200 }));
  assert.throws(
    () => createEgressProxy({ parameters: parameters({ rules: [rule('r', 'docs.example.com', ['GET'], '/a/../b')] }), secrets, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] }),
    /egress parameters are not usable: egress rule r: the path prefix \/a\/\.\.\/b is not a normalised path/,
  );
  assert.throws(
    () => createEgressProxy({ parameters: parameters({ rules: [rule('r', 'docs.example.com', ['GET'], '/', ['stranger'])] }), secrets, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] }),
    /role stranger has no egress budget/,
  );
  const zero = { requests: 0, bytes: 0, spend: 0 };
  assert.throws(
    () => createEgressProxy({ parameters: parameters(), secrets, transport: fake.transport, mint: noMint, initialUsage: { session: zero, perRole: [{ role: CODER, usage: zero }, { role: CODER, usage: zero }] }, handedOut: [] }),
    /names role coder twice/,
  );
});

test('loopback model routes require an initial keyless model POST and never follow redirects', async () => {
  const local = 'puny-8081.fwa-local.invalid';
  const endpoint = 'https://' + local + '/v1/chat/completions';
  const upstream = 'https://api.github.com/repos/acme/app';
  const fake = fakeTransport(() => ({ status: 307, headers: [{ name: 'location', value: upstream }] }));
  const remote = fakeTransport(() => ({ status: 307, headers: [{ name: 'location', value: endpoint }] }));
  const rules = [rule('local', local, ['GET', 'POST'], '/'), rule('remote', 'api.github.com', ['POST'], '/')];
  const options = { parameters: parameters({ rules, bindings: [] }), secrets, transport: remote.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] };
  const proxy = createEgressProxy({ ...options, localModels: fake.transport });
  const tool = request('POST', endpoint);
  assert.equal(caller.kind, 'Tool');
  const model = { ...tool, caller: { ...caller, kind: 'Model' as const } };
  assert.equal((await createEgressProxy(options).request(model, never)).kind, 'Denied');
  const bound = createEgressProxy({ ...options, localModels: fake.transport,
    parameters: parameters({ rules, bindings: [{ ...githubBinding, hosts: [host(local)] }] }) });
  assert.equal((await bound.request(model, never)).kind, 'Denied');
  for (const attempt of [tool, { ...model, method: 'GET' as const }, { ...model, url: request('POST', endpoint + '?x=1').url },
    { ...model, url: request('POST', upstream).url }]) {
    assert.equal((await proxy.request(attempt, never)).kind, 'Denied');
  }
  assert.equal(fake.sent.length, 0);
  assert.equal(remote.sent.length, 1);
  await proxy.request(model, never);
  assert.equal(fake.sent.length, 1);
  assert.equal(remote.sent.length, 1);
});
