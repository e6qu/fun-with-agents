// A ChatGPT sign-in as a minted credential (design 24.3, 24.4): the proxy
// renews the OpenAI access token from the sign-in's refresh token, refuses a
// grant without the plan's scopes, and keeps the refresh token that replaces
// the one it sent, never sending a replaced one again. No network: OpenAI's
// token endpoint and the API are a fake transport, and the clock is a variable.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHATGPT_RESOURCE, err, none, ok } from '@fwa/core';
import type { EgressParameters, MintedCredential, Result, SecretBinding, SecretId } from '@fwa/core';
import { checkEgressParameters, createCredentialMint, createEgressProxy, exchangeRequest, exchangeToken, keepNowhere } from '../src/index.ts';
import type { KeepInput, Secrets, TransportRequest } from '../src/index.ts';
import { CODER, fakeTransport, header, host, NO_USAGE, parameters, request, rule, secretId, text } from './support.ts';
import type { Reply } from './support.ts';

const CHATGPT = secretId('chatgpt');
const SIGN_IN = secretId('chatgpt-sign-in');
const CLIENT_ID = 'oaiapp_0123456789abcdef';
const FIRST_REFRESH = 'rt_first-0123456789abcdefghijklmnop';
const START = 1_800_000_000_000;
const HOUR = 3_600_000;
const TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
const PLAN_SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';

const signIn: MintedCredential = { kind: 'ChatGptSignIn', id: CHATGPT, clientId: CLIENT_ID, signIn: SIGN_IN, handOut: { kind: 'Never' } };

const openaiBinding: SecretBinding = {
  secret: CHATGPT,
  hosts: [host('api.openai.com')],
  requests: { kind: 'Only', methods: ['POST'], paths: [{ kind: 'Prefix', prefix: '/v1/responses' }] },
  attach: { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' },
  roles: [CODER],
};

const withSignIn = (overrides: Partial<EgressParameters> = {}): EgressParameters =>
  parameters({ rules: [rule('openai', 'api.openai.com', ['POST'], '/v1/responses')], bindings: [openaiBinding], credentials: [signIn], ...overrides });

const form = (sent: TransportRequest | undefined): URLSearchParams => new URLSearchParams(sent?.body === undefined ? '' : text(sent.body));

const tokenAnswer = (n: number, overrides: { readonly [key: string]: unknown } = {}): Reply => ({
  status: 200,
  headers: [{ name: 'content-type', value: 'application/json' }],
  body: JSON.stringify({ access_token: `at_access${String(n)}_0123456789abcdef`, token_type: 'Bearer', expires_in: 3600, scope: PLAN_SCOPE, refresh_token: `rt_refresh${String(n)}_0123456789abcdef`, ...overrides }),
});

/** A store that serves the sign-in from a variable, and a keep that writes it there, or refuses. */
function signInStore(keeps: boolean): { readonly secrets: Secrets; readonly keep: KeepInput; readonly kept: string[]; current: () => string } {
  let value = FIRST_REFRESH;
  const kept: string[] = [];
  return {
    secrets: { read: (id: SecretId) => Promise.resolve(id === SIGN_IN ? ok(value) : err({ kind: 'SecretMissing', id })) },
    keep: (id, next): Promise<Result<void, string>> => {
      if (id !== SIGN_IN) return Promise.resolve(err(`not a sign-in: ${id}`));
      if (!keeps) return Promise.resolve(err('the disk is full'));
      kept.push(next);
      value = next;
      return Promise.resolve(ok(undefined));
    },
    kept,
    current: () => value,
  };
}

function world(store: ReturnType<typeof signInStore>, token: (sent: TransportRequest, n: number) => Reply, upstream: (sent: TransportRequest) => Reply) {
  let now = START;
  let minted = 0;
  const fake = fakeTransport((sent) => {
    if (sent.url === TOKEN_URL) {
      minted += 1;
      return token(sent, minted);
    }
    return upstream(sent);
  });
  const mint = createCredentialMint({ transport: fake.transport, now: () => now, keep: store.keep });
  const proxy = createEgressProxy({ parameters: withSignIn(), secrets: store.secrets, transport: fake.transport, mint, initialUsage: NO_USAGE, handedOut: [] });
  return {
    proxy,
    sent: fake.sent,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const never = new AbortController().signal;
const call = () => request('POST', 'https://api.openai.com/v1/responses', { body: '{"model":"gpt-5.2"}' });
const echoAuthorization = (sent: TransportRequest): Reply => ({ status: 200, headers: [{ name: 'content-type', value: 'text/plain' }], body: `you sent ${header(sent.headers, 'authorization') ?? 'nothing'}` });

test('a ChatGPT sign-in is renewed by the refresh token grant for the API, and the form is counted without the refresh token', () => {
  const asked = exchangeRequest(signIn, FIRST_REFRESH, '');
  assert.equal(asked.method, 'POST');
  assert.deepEqual(asked.url, { host: 'auth.openai.com', path: '/api/accounts/oauth/token', query: '' });
  const sent = new URLSearchParams(text(asked.body));
  assert.deepEqual([...sent.entries()], [
    ['grant_type', 'refresh_token'],
    ['client_id', CLIENT_ID],
    ['resource', CHATGPT_RESOURCE],
    ['refresh_token', FIRST_REFRESH],
  ]);
  assert.equal(header(asked.headers, 'authorization'), undefined);
  const counted = `grant_type=refresh_token&client_id=${CLIENT_ID}&resource=${encodeURIComponent(CHATGPT_RESOURCE)}`;
  assert.equal(asked.countedBytes, TOKEN_URL.length + counted.length);
});

test('a token is taken only with the plan scopes granted, and the refresh token that replaces the one sent is given back', () => {
  const answer = (status: number, body: { readonly [key: string]: unknown }) => exchangeToken(signIn, status, Buffer.from(JSON.stringify(body)), START);
  const full = { access_token: 'at_access_0123456789abcdef', token_type: 'bearer', expires_in: 3600, scope: PLAN_SCOPE, refresh_token: 'rt_next_0123456789abcdef' };
  assert.deepEqual(answer(200, full), ok({ token: { value: 'at_access_0123456789abcdef', expiresAt: START + HOUR }, nextInput: { kind: 'Some', value: 'rt_next_0123456789abcdef' } }));
  // A grant that leaves the refresh token as it was says nothing of it.
  const { refresh_token: _kept, ...unchanged } = full;
  assert.deepEqual(answer(200, unchanged), ok({ token: { value: 'at_access_0123456789abcdef', expiresAt: START + HOUR }, nextInput: none }));
  // The person turned token sharing off: the account signs in, and its plan may not be used.
  const unshared = answer(200, { ...full, scope: 'openid profile email offline_access resource.invoke' });
  assert.ok(!unshared.ok && unshared.error.includes('chatgpt.tokens.use.direct') && unshared.error.includes('fwa login chatgpt'), JSON.stringify(unshared));
  const unsaid = answer(200, { ...full, scope: undefined });
  assert.ok(!unsaid.ok && unsaid.error.includes('scopes'));
  const notBearer = answer(200, { ...full, token_type: 'mac' });
  assert.ok(!notBearer.ok);
  const unstated = answer(200, { ...full, expires_in: undefined });
  assert.ok(!unstated.ok && unstated.error.includes('expires_in'));
  const shortReplacement = answer(200, { ...full, refresh_token: 'short' });
  assert.ok(!shortReplacement.ok && shortReplacement.error.includes('refresh_token'));
  // A refresh token that will never be taken again: only signing in again helps, and the answer's text is not passed on.
  const spent = answer(400, { error: 'invalid_grant', error_description: `token ${FIRST_REFRESH} was reused` });
  assert.ok(!spent.ok && spent.error.includes('invalid_grant') && spent.error.includes('sign in again') && !spent.error.includes(FIRST_REFRESH), JSON.stringify(spent));
});

test('a model request carries the access token, and the replacement refresh token is kept before the token is used', async () => {
  const store = signInStore(true);
  const w = world(store, (_sent, n) => tokenAnswer(n), echoAuthorization);
  const outcome = await w.proxy.request(call(), never);
  assert.equal(outcome.kind, 'Responded');
  const tokenRequest = w.sent[0];
  assert.equal(tokenRequest?.url, TOKEN_URL);
  assert.equal(form(tokenRequest).get('refresh_token'), FIRST_REFRESH);
  assert.equal(header(w.sent[1]?.headers ?? [], 'authorization'), 'Bearer at_access1_0123456789abcdef');
  assert.deepEqual(store.kept, ['rt_refresh1_0123456789abcdef']);

  // An hour on, the token is renewed with the refresh token that replaced the first.
  w.advance(HOUR);
  await w.proxy.request(call(), never);
  const renewals = w.sent.filter((sent) => sent.url === TOKEN_URL);
  assert.equal(renewals.length, 2);
  assert.equal(form(renewals[1]).get('refresh_token'), 'rt_refresh1_0123456789abcdef');
  assert.equal(store.current(), 'rt_refresh2_0123456789abcdef');
});

test('a replacement that could not be kept refuses the request, and the replaced refresh token is never sent again', async () => {
  const store = signInStore(false);
  const w = world(store, (_sent, n) => tokenAnswer(n), echoAuthorization);
  const refused = await w.proxy.request(call(), never);
  assert.equal(refused.kind, 'Denied');
  const denial = refused.kind === 'Denied' ? refused.denial : undefined;
  assert.equal(denial?.kind, 'CredentialUnavailable');
  assert.ok(denial?.kind === 'CredentialUnavailable' && denial.detail.includes('could not be kept') && denial.detail.includes('the disk is full'), JSON.stringify(denial));
  // The store still holds the first refresh token; the mint sends the one that replaced it.
  await w.proxy.request(call(), never);
  const renewals = w.sent.filter((sent) => sent.url === TOKEN_URL);
  assert.deepEqual(renewals.map((sent) => form(sent).get('refresh_token')), [FIRST_REFRESH, 'rt_refresh1_0123456789abcdef']);
});

test('a refresh token the endpoint gave is redacted wherever it comes back', async () => {
  const store = signInStore(true);
  const w = world(store, (_sent, n) => tokenAnswer(n), () => ({ status: 200, headers: [{ name: 'content-type', value: 'text/plain' }], body: 'echo rt_refresh1_0123456789abcdef' }));
  const outcome = await w.proxy.request(call(), never);
  assert.equal(outcome.kind, 'Responded');
  const body = outcome.kind === 'Responded' ? text(outcome.response.body.bytes) : '';
  assert.ok(!body.includes('rt_refresh1_0123456789abcdef'), body);
});

test('a sign-in whose grant lacks the plan scopes refuses the model request, and says how to allow it', async () => {
  const store = signInStore(true);
  const w = world(store, (_sent, n) => tokenAnswer(n, { scope: 'openid offline_access' }), echoAuthorization);
  const refused = await w.proxy.request(call(), never);
  assert.equal(refused.kind, 'Denied');
  assert.equal(w.sent.filter((sent) => sent.url !== TOKEN_URL).length, 0);
  const detail = refused.kind === 'Denied' && refused.denial.kind === 'CredentialUnavailable' ? refused.denial.detail : '';
  assert.ok(detail.includes('token sharing'), detail);
});

test('a host that keeps no sign-in cannot use one', async () => {
  const store = { ...signInStore(true), keep: keepNowhere };
  const w = world(store, (_sent, n) => tokenAnswer(n), echoAuthorization);
  const refused = await w.proxy.request(call(), never);
  assert.ok(refused.kind === 'Denied' && refused.denial.kind === 'CredentialUnavailable' && refused.denial.detail.includes('secrets.signIns'), JSON.stringify(refused.kind === 'Denied' ? refused.denial : refused.kind));
});

test('a ChatGPT sign-in is never handed out, names an issued client ID, and its token endpoint is the proxy\'s alone', () => {
  const kinds = (overrides: Partial<EgressParameters>): readonly string[] => checkEgressParameters(withSignIn(overrides)).map((problem) => problem.kind);
  assert.deepEqual(kinds({}), []);
  assert.ok(kinds({ credentials: [{ ...signIn, handOut: { kind: 'ToRoles', roles: [CODER] } }] }).includes('MalformedCredential'));
  assert.ok(kinds({ credentials: [{ ...signIn, clientId: 'dynamic_agent_client' }] }).includes('MalformedCredential'));
  assert.ok(kinds({ credentials: [{ ...signIn, clientId: 'two words' }] }).includes('MalformedCredential'));
  assert.ok(kinds({ rules: [...withSignIn().rules, rule('auth', 'auth.openai.com', ['POST'], '/api/accounts')] }).includes('TokenEndpointAllowed'));
  assert.ok(kinds({ bindings: [openaiBinding, { ...openaiBinding, secret: SIGN_IN, hosts: [host('api.openai.com')], requests: { kind: 'Only', methods: ['POST'], paths: [{ kind: 'Prefix', prefix: '/v1/other' }] } }] }).includes('CredentialInputBound'));
});
