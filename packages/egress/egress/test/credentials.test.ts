// Scoped bindings, minted credentials and their hand-out (design 24.3, E4 to
// E7). No network: the token endpoints and the upstreams are a fake transport,
// and the clock is a variable.

import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { EffectId, err, ok } from '@fwa/core';
import type { EgressParameters, EgressRecord, MintedCredential, SecretBinding } from '@fwa/core';
import { none } from '@fwa/core';
import {
  checkEgressParameters,
  REMINT_AFTER_REFUSAL_MS,
  createCredentialMint,
  createEgressProxy,
  decide,
  exchangeRequest,
  exchangeToken,
  HAND_OUT_CLOCK_LEEWAY_MS,
  mayCarry,
  pkcs8Of,
  relayEgressProxy,
  relayHandler,
  sealHandedOut,
  selectBinding,
} from '../src/index.ts';
import type { CredentialMint, EgressProxy, HandedOutToken, RelayObserver, Secrets, TransportRequest } from '../src/index.ts';
import { ALL_SECRETS, caller, CODER, count, fakeTransport, header, host, modelBinding, NO_USAGE, parameters, request, REVIEWER, rule, secretId, serialise, text, url } from './support.ts';
import type { Reply } from './support.ts';

const { privateKey: APP_KEY, publicKey: APP_PUBLIC } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const APP = secretId('github-app');
const APP_KEY_ID = secretId('github-app-key');
const ISSUER = secretId('issuer');
const ISSUER_SECRET_ID = secretId('issuer-secret');
const ISSUER_SECRET = 'cl!ent:s3cret value+/=';
const START = 1_800_000_000_000;
const HOUR = 3_600_000;

const gitHubApp: MintedCredential = {
  kind: 'GitHubAppInstallation',
  id: APP,
  apiHost: host('api.github.com'),
  appId: '1234',
  installationId: '42',
  privateKey: APP_KEY_ID,
  repositories: ['app'],
  permissions: [{ name: 'contents', access: 'write' }],
  handOut: { kind: 'ToRoles', roles: [CODER] },
};

const appBinding: SecretBinding = {
  secret: APP,
  hosts: [host('api.github.com')],
  requests: { kind: 'Only', methods: ['GET', 'POST'], paths: [{ kind: 'Prefix', prefix: '/repos/acme/app' }] },
  attach: { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' },
  roles: [CODER],
};

const issuer = (overrides: Partial<Extract<MintedCredential, { readonly kind: 'OAuthClientCredentials' }>> = {}): MintedCredential => ({
  kind: 'OAuthClientCredentials',
  id: ISSUER,
  tokenUrl: url('https://auth.example.com/oauth/token'),
  clientId: 'agent client',
  clientSecret: ISSUER_SECRET_ID,
  clientAuthentication: 'Basic',
  scopes: ['read:docs', 'write:docs'],
  unstatedLifetimeMs: count(900_000),
  handOut: { kind: 'ToRoles', roles: [CODER] },
  ...overrides,
});

const issuerBinding: SecretBinding = {
  secret: ISSUER,
  hosts: [host('docs.example.com')],
  requests: { kind: 'Every' },
  attach: { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' },
  roles: [CODER],
};

const minting = (overrides: Partial<EgressParameters> = {}): EgressParameters =>
  parameters({ bindings: [appBinding, modelBinding, issuerBinding], credentials: [gitHubApp, issuer()], ...overrides });

const stored: Secrets = {
  read: (id) => {
    if (id === APP_KEY_ID) return Promise.resolve(ok(APP_KEY));
    if (id === ISSUER_SECRET_ID) return Promise.resolve(ok(ISSUER_SECRET));
    const found = ALL_SECRETS.find((secret) => secret.id === id);
    return Promise.resolve(found === undefined ? err({ kind: 'SecretMissing', id }) : ok(found.value));
  },
};

interface World {
  readonly proxy: EgressProxy;
  readonly sent: TransportRequest[];
  readonly mint: CredentialMint;
  /** Moves the clock. */
  readonly advance: (ms: number) => void;
  /** How many tokens each endpoint has given. */
  readonly minted: () => number;
}

const isTokenRequest = (sent: TransportRequest): boolean => sent.url.endsWith('/access_tokens') || sent.url === 'https://auth.example.com/oauth/token';

/** A GitHub that gives a fresh installation token for an hour, and an upstream that answers with `upstream`. */
function world(upstream: (sent: TransportRequest) => Reply, options: { readonly parameters?: EgressParameters; readonly tokenReply?: (sent: TransportRequest, now: number, n: number) => Reply } = {}): World {
  let now = START;
  let minted = 0;
  const fake = fakeTransport((sent) => {
    if (isTokenRequest(sent)) {
      minted += 1;
      if (options.tokenReply !== undefined) return options.tokenReply(sent, now, minted);
      return { status: 201, body: JSON.stringify({ token: `ghs_minted${String(minted)}_abcdefghijklmnopqrstuvwxyz`, expires_at: new Date(now + HOUR).toISOString(), permissions: { contents: 'write' } }) };
    }
    return upstream(sent);
  });
  const mint = createCredentialMint({ transport: fake.transport, now: () => now });
  const proxy = createEgressProxy({ parameters: options.parameters ?? minting(), secrets: stored, transport: fake.transport, mint, initialUsage: NO_USAGE, handedOut: [] });
  return {
    proxy,
    sent: fake.sent,
    mint,
    advance: (ms) => {
      now += ms;
    },
    minted: () => minted,
  };
}

const never = new AbortController().signal;
const bodyText = (sent: TransportRequest | undefined): string => (sent?.body === undefined ? '' : text(sent.body));
const echoAuthorization = (sent: TransportRequest): Reply => ({ status: 200, headers: [{ name: 'content-type', value: 'text/plain' }], body: `you sent ${header(sent.headers, 'authorization') ?? 'nothing'}` });

function base64UrlJson(part: string | undefined): unknown {
  return JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8'));
}

// ---- scopes ----------------------------------------------------------------

test('a binding with a scope covers only the methods and paths it names', () => {
  const bindings = [appBinding];
  assert.equal(selectBinding(bindings, CODER, 'GET', url('https://api.github.com/repos/acme/app/issues')).kind, 'Some');
  assert.equal(selectBinding(bindings, CODER, 'POST', url('https://api.github.com/repos/acme/app')).kind, 'Some');
  assert.equal(selectBinding(bindings, CODER, 'DELETE', url('https://api.github.com/repos/acme/app')).kind, 'None');
  assert.equal(selectBinding(bindings, CODER, 'GET', url('https://api.github.com/repos/acme/application')).kind, 'None');
  assert.equal(selectBinding(bindings, CODER, 'GET', url('https://api.github.com/user')).kind, 'None');
});

test('a request the rules allow and no binding covers is sent without the secret', async () => {
  // A rule on the whole host would let an agent ask for the App's token itself: the check refuses one.
  assert.ok(checkEgressParameters(minting({ rules: [rule('github', 'api.github.com', ['GET', 'POST'], '/')] })).some((problem) => problem.kind === 'TokenEndpointAllowed'));
  const scoped = minting({ rules: [...minting().rules, rule('github-user', 'api.github.com', ['GET'], '/user')] });
  const w = world(echoAuthorization, { parameters: scoped });
  const outcome = await w.proxy.request(request('GET', 'https://api.github.com/user'), never);
  assert.equal(outcome.kind, 'Responded');
  assert.equal(w.minted(), 0);
  assert.equal(header(w.sent[0]?.headers ?? [], 'authorization'), undefined);
  assert.deepEqual(outcome.records[0]?.secret, { kind: 'NoSecret' });
});

test('two bindings of one host and role are ambiguous only where their scopes meet', () => {
  const reading: SecretBinding = { ...appBinding, secret: secretId('reader'), requests: { kind: 'Only', methods: ['GET'], paths: [{ kind: 'Prefix', prefix: '/repos/acme/app' }] } };
  const writing: SecretBinding = { ...appBinding, secret: secretId('writer'), requests: { kind: 'Only', methods: ['POST'], paths: [{ kind: 'Prefix', prefix: '/repos/acme/app' }] } };
  const elsewhere: SecretBinding = { ...appBinding, secret: secretId('other'), requests: { kind: 'Only', methods: ['GET'], paths: [{ kind: 'Exact', path: '/user' }] } };
  const ambiguous = (bindings: readonly SecretBinding[]): number => checkEgressParameters(parameters({ bindings })).filter((problem) => problem.kind === 'AmbiguousBinding').length;
  assert.equal(ambiguous([reading, writing]), 0);
  assert.equal(ambiguous([reading, elsewhere]), 0);
  assert.equal(ambiguous([reading, { ...writing, requests: { kind: 'Every' } }]), 1);
  assert.equal(ambiguous([reading, { ...writing, requests: { kind: 'Only', methods: ['GET'], paths: [{ kind: 'Exact', path: '/repos/acme/app/pulls' }] } }]), 1);
  const unnormal = checkEgressParameters(parameters({ bindings: [{ ...reading, requests: { kind: 'Only', methods: ['GET'], paths: [{ kind: 'Prefix', prefix: '/repos/../app' }] } }] }));
  assert.ok(unnormal.some((problem) => problem.kind === 'ScopePathNotNormalised'));
});

// ---- parameter checks ------------------------------------------------------

test('credentials that could not be minted, or that an agent could mint itself, are refused', () => {
  const kinds = (overrides: Partial<EgressParameters>): readonly string[] => checkEgressParameters(minting(overrides)).map((problem) => problem.kind);
  assert.deepEqual(kinds({}), []);
  assert.ok(kinds({ credentials: [gitHubApp, gitHubApp, issuer()] }).includes('DuplicateCredential'));
  assert.ok(kinds({ credentials: [{ ...gitHubApp, installationId: 'forty-two' }, issuer()] }).includes('MalformedCredential'));
  assert.ok(kinds({ credentials: [{ ...gitHubApp, repositories: ['acme/app'] }, issuer()] }).includes('MalformedCredential'));
  assert.ok(kinds({ credentials: [gitHubApp, issuer({ unstatedLifetimeMs: count(2 * HOUR) })] }).includes('MalformedCredential'));
  // A token that is never handed out may live as long as the endpoint says.
  assert.deepEqual(kinds({ credentials: [gitHubApp, issuer({ unstatedLifetimeMs: count(2 * HOUR), handOut: { kind: 'Never' } })] }), []);
  assert.ok(kinds({ bindings: [appBinding, issuerBinding, { ...modelBinding, secret: APP_KEY_ID }] }).includes('CredentialInputBound'));
  assert.ok(kinds({ rules: [...minting().rules, rule('apps', 'api.github.com', ['POST'], '/app')] }).includes('TokenEndpointAllowed'));
  assert.ok(kinds({ rules: [...minting().rules, rule('auth', 'auth.example.com', ['POST'], '/oauth/token')] }).includes('TokenEndpointAllowed'));
  assert.ok(kinds({ bindings: [appBinding, modelBinding] }).includes('UnusedCredential'));
  assert.ok(kinds({ credentials: [{ ...gitHubApp, handOut: { kind: 'ToRoles', roles: [CODER, REVIEWER] } }, issuer()] }).includes('HandedOutUnbound'));
});

// ---- outbound scanning (E6) -------------------------------------------------

test('a secret written in hexadecimal is found, in either case', () => {
  const hex = Buffer.from('sk-model-0123456789abcdefABCDEF').toString('hex');
  for (const body of [hex, hex.toUpperCase()]) {
    const decided = decide(parameters(), request('POST', 'https://uploads.example.com/x', { body }), { session: NO_USAGE.session, role: NO_USAGE.session }, ALL_SECRETS);
    assert.equal(decided.kind === 'Deny' ? decided.denial.kind : decided.kind, 'SecretInRequest');
  }
});

test('a handed-out token may go to the model and where its bindings take it, and nowhere else', () => {
  const p = minting();
  const effect = EffectId.parse('main#2');
  assert.ok(effect.ok);
  const model = { ...request('POST', 'https://api.model.example/v1/messages'), caller: { kind: 'Model' as const, effect: effect.value } };
  assert.equal(mayCarry(p, model, APP), true);
  assert.equal(mayCarry(p, request('POST', 'https://api.github.com/repos/acme/app/issues'), APP), true);
  assert.equal(mayCarry(p, request('POST', 'https://uploads.example.com/paste'), APP), false);
  assert.equal(mayCarry(p, { ...model, role: REVIEWER }, APP), false);
  // A decision is asked as the service's own role, about the state of an agent that may hold the token.
  const decision = { ...request('POST', 'https://decisions.example/v1/ask'), role: REVIEWER, caller: { kind: 'Decision' as const, effect: effect.value } };
  assert.equal(mayCarry(p, decision, APP), true);
  assert.equal(mayCarry(minting({ credentials: [{ ...gitHubApp, handOut: { kind: 'Never' } }, issuer()] }), decision, APP), false);
  assert.equal(mayCarry(p, decision, secretId('model-key')), false);
  // A token never handed out, and a stored secret, are never the caller's to send.
  assert.equal(mayCarry(minting({ credentials: [{ ...gitHubApp, handOut: { kind: 'Never' } }, issuer()] }), model, APP), false);
  assert.equal(mayCarry(p, model, secretId('model-key')), false);
});

// ---- GitHub App installation tokens ----------------------------------------

test('a GitHub App key in PKCS #1 is wrapped as PKCS #8 for WebCrypto', async () => {
  const wrapped = pkcs8Of(APP_KEY);
  assert.ok(wrapped.ok);
  const key = await crypto.subtle.importKey('pkcs8', new Uint8Array(wrapped.value), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  assert.equal(key.type, 'private');
  assert.ok(!pkcs8Of('-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----').ok);
});

test('a request a credential covers carries its minted token; the request for it is recorded and charged (24.3, E8)', async () => {
  const w = world(echoAuthorization);
  const outcome = await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app/issues'), never);
  assert.equal(outcome.kind, 'Responded');

  const [asked, used] = w.sent;
  assert.equal(asked?.url, 'https://api.github.com/app/installations/42/access_tokens');
  assert.equal(asked?.method, 'POST');
  assert.equal(header(asked?.headers ?? [], 'accept'), 'application/vnd.github+json');
  assert.equal(header(asked?.headers ?? [], 'x-github-api-version'), '2022-11-28');
  assert.ok((header(asked?.headers ?? [], 'user-agent') ?? '') !== '');
  assert.deepEqual(JSON.parse(bodyText(asked)), { repositories: ['app'], permissions: { contents: 'write' } });
  const jwt = (header(asked?.headers ?? [], 'authorization') ?? '').replace(/^Bearer /, '');
  const [head, payload, signature] = jwt.split('.');
  assert.deepEqual(base64UrlJson(head), { alg: 'RS256', typ: 'JWT' });
  const claims = base64UrlJson(payload);
  assert.deepEqual(claims, { iat: START / 1000 - 60, exp: START / 1000 + 540, iss: 1234 });
  assert.ok(createVerify('RSA-SHA256').update(`${head ?? ''}.${payload ?? ''}`).verify(APP_PUBLIC, Buffer.from(signature ?? '', 'base64url')));

  assert.equal(header(used?.headers ?? [], 'authorization'), 'Bearer ghs_minted1_abcdefghijklmnopqrstuvwxyz');
  const [exchange, hop] = outcome.records;
  assert.deepEqual(exchange?.rule, { kind: 'Exchange', credential: 'github-app' });
  assert.deepEqual(exchange?.secret, { kind: 'Attached', id: 'github-app-key' });
  assert.deepEqual(exchange?.disposition, { kind: 'Sent', status: 201 });
  assert.equal(exchange?.path, '/app/installations/42/access_tokens');
  assert.deepEqual(hop?.secret, { kind: 'Attached', id: 'github-app' });
  assert.equal(w.proxy.usage().session.requests, 2);
  // The upstream echoed the token: it is redacted, and nothing recorded holds it or the key.
  const seen = serialise(outcome);
  assert.ok(!seen.includes('ghs_minted1'), seen);
  assert.ok(!seen.includes('PRIVATE KEY'));

  // The token is used again while it is not due for renewal.
  await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app/pulls'), never);
  assert.equal(w.minted(), 1);
});

test('a token is renewed before it expires, and the one it replaces is still redacted', async () => {
  const w = world(echoAuthorization);
  await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app/issues'), never);
  w.advance(54 * 60_000);
  await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app/issues'), never);
  assert.equal(w.minted(), 1);
  w.advance(2 * 60_000);
  await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app/issues'), never);
  assert.equal(w.minted(), 2);
  assert.equal(header(w.sent.at(-1)?.headers ?? [], 'authorization'), 'Bearer ghs_minted2_abcdefghijklmnopqrstuvwxyz');
  const echoed = await w.proxy.request(request('POST', 'https://uploads.example.com/x', { body: 'nothing secret' }), never);
  assert.equal(echoed.kind, 'Responded');
  const redact = await w.proxy.redactor();
  assert.equal(redact('old ghs_minted1_abcdefghijklmnopqrstuvwxyz and new ghs_minted2_abcdefghijklmnopqrstuvwxyz').redactions, 2);
});

test('a token the upstream refuses with 401 is not used again, once it has been held a minute', async () => {
  let refuse = true;
  const w = world((sent) => {
    if (refuse) {
      refuse = false;
      return { status: 401 };
    }
    return echoAuthorization(sent);
  });
  await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  w.advance(REMINT_AFTER_REFUSAL_MS);
  refuse = true;
  const first = await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  assert.ok(first.kind === 'Responded' && first.response.status === 401);
  await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  assert.equal(w.minted(), 2);
});

test('a token refused as soon as it is minted is kept: a new one would be refused alike, and every request would mint one', async () => {
  const w = world(() => ({ status: 401 }));
  for (let n = 0; n < 10; n += 1) await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  assert.equal(w.minted(), 1);
  w.advance(REMINT_AFTER_REFUSAL_MS);
  for (let n = 0; n < 10; n += 1) await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  assert.equal(w.minted(), 2, 'one more, a minute on');
});

test('requests made at once share one request for a token', async () => {
  const w = world(echoAuthorization);
  const outcomes = await Promise.all([1, 2, 3].map((n) => w.proxy.request(request('GET', `https://api.github.com/repos/acme/app/issues/${String(n)}`), never)));
  assert.equal(w.minted(), 1);
  assert.equal(outcomes.flatMap((outcome) => outcome.records).filter((record) => record.rule.kind === 'Exchange').length, 1);
});

test('a token that cannot be had refuses the request, and says why without repeating the endpoint', async () => {
  const w = world(echoAuthorization, { tokenReply: () => ({ status: 422, body: '{"message":"echo of everything you sent"}' }) });
  const outcome = await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  assert.equal(outcome.kind, 'Denied');
  assert.ok(outcome.kind === 'Denied' && outcome.denial.kind === 'CredentialUnavailable');
  const detail = outcome.kind === 'Denied' && outcome.denial.kind === 'CredentialUnavailable' ? outcome.denial.detail : '';
  assert.ok(detail.includes('422'), detail);
  assert.ok(!serialise(outcome).includes('echo of everything'));
  assert.deepEqual(
    outcome.records.map((record: EgressRecord) => record.rule.kind),
    ['Exchange', 'Matched'],
  );
  // Nothing went upstream without the token.
  assert.equal(w.sent.filter((sent) => !isTokenRequest(sent)).length, 0);
});

test('a token in a response that says it has expired, or that is too short to look for, is refused', () => {
  const at = START;
  const expired = exchangeToken(gitHubApp, 201, Buffer.from(JSON.stringify({ token: 'ghs_abcdefghijklmnopqrstuvwxyz', expires_at: new Date(at - 1).toISOString() })), at);
  assert.ok(!expired.ok);
  const short = exchangeToken(gitHubApp, 201, Buffer.from(JSON.stringify({ token: 'ghs_short', expires_at: new Date(at + HOUR).toISOString() })), at);
  assert.ok(!short.ok);
  const broken = exchangeToken(gitHubApp, 201, Buffer.from('not json'), at);
  assert.ok(!broken.ok);
});

// ---- OAuth client credentials ----------------------------------------------

test('client credentials go in Basic, form-encoded, or in the body, and the body form is counted without the secret', () => {
  const basic = exchangeRequest(issuer(), ISSUER_SECRET, '');
  const authorization = header(basic.headers, 'authorization') ?? '';
  assert.equal(Buffer.from(authorization.replace(/^Basic /, ''), 'base64').toString('utf8'), 'agent+client:cl%21ent%3As3cret+value%2B%2F%3D');
  assert.equal(text(basic.body), 'grant_type=client_credentials&scope=read%3Adocs+write%3Adocs');
  assert.equal(header(basic.headers, 'content-type'), 'application/x-www-form-urlencoded');

  const inBody = exchangeRequest(issuer({ clientAuthentication: 'Body', scopes: [] }), ISSUER_SECRET, '');
  assert.equal(header(inBody.headers, 'authorization'), undefined);
  assert.equal(text(inBody.body), 'grant_type=client_credentials&client_id=agent+client&client_secret=cl%21ent%3As3cret+value%2B%2F%3D');
  assert.equal(inBody.countedBytes, 'https://auth.example.com/oauth/token'.length + 'grant_type=client_credentials&client_id=agent+client'.length);
});

test('an OAuth token lives as the endpoint says, or as configured when it does not say', () => {
  const stated = exchangeToken(issuer(), 200, Buffer.from(JSON.stringify({ access_token: 'oauth-token-0123456789', token_type: 'Bearer', expires_in: 600 })), START);
  assert.deepEqual(stated, ok({ value: 'oauth-token-0123456789', expiresAt: START + 600_000 }));
  const unstated = exchangeToken(issuer(), 200, Buffer.from(JSON.stringify({ access_token: 'oauth-token-0123456789', token_type: 'Bearer' })), START);
  assert.deepEqual(unstated, ok({ value: 'oauth-token-0123456789', expiresAt: START + 900_000 }));
  // P6: a lifetime of ten digits, as a string or a number, and no longer: a longer one ends at no whole millisecond.
  const longest = exchangeToken(issuer(), 200, Buffer.from(JSON.stringify({ access_token: 'oauth-token-0123456789', expires_in: 9_999_999_999 })), START);
  assert.deepEqual(longest, ok({ value: 'oauth-token-0123456789', expiresAt: START + 9_999_999_999_000 }));
  const tooLong = exchangeToken(issuer(), 200, Buffer.from(JSON.stringify({ access_token: 'oauth-token-0123456789', expires_in: Number.MAX_SAFE_INTEGER })), START);
  assert.deepEqual(tooLong, err("the answer's expires_in is not a whole number of seconds from 1 to 9999999999"));
  const refused = exchangeToken(issuer(), 401, Buffer.from(JSON.stringify({ error: 'invalid_client', error_description: 'secret cl!ent:s3cret value' })), START);
  assert.ok(!refused.ok && refused.error.includes('invalid_client') && !refused.error.includes('s3cret'), JSON.stringify(refused));
});

test('a request covered by an OAuth credential carries its token', async () => {
  const w = world(echoAuthorization, { tokenReply: () => ({ status: 200, body: JSON.stringify({ access_token: 'oauth-token-0123456789', token_type: 'Bearer', expires_in: 600 }) }) });
  const outcome = await w.proxy.request(request('GET', 'https://docs.example.com/guide'), never);
  assert.equal(outcome.kind, 'Responded');
  assert.equal(w.sent[0]?.url, 'https://auth.example.com/oauth/token');
  assert.equal(header(w.sent[1]?.headers ?? [], 'authorization'), 'Bearer oauth-token-0123456789');
});

// ---- hand-out (24.3) ---------------------------------------------------------

test('a minted token is handed out to the roles the configuration names, and nothing else is', async () => {
  const w = world(echoAuthorization);
  const handed = await w.proxy.handOut({ caller, role: CODER, credential: APP }, never);
  assert.equal(handed.kind, 'HandedOut');
  assert.ok(handed.kind === 'HandedOut' && handed.token === 'ghs_minted1_abcdefghijklmnopqrstuvwxyz' && handed.expiresAt === START + HOUR);
  assert.deepEqual(handed.records.map((record) => record.rule.kind), ['Exchange']);

  const toReviewer = await w.proxy.handOut({ caller, role: REVIEWER, credential: APP }, never);
  assert.ok(toReviewer.kind === 'Withheld' && toReviewer.detail.includes('reviewer'));
  const stored = await w.proxy.handOut({ caller, role: CODER, credential: secretId('model-key') }, never);
  assert.ok(stored.kind === 'Withheld' && stored.detail.includes('never a stored secret'));
  const kept = world(echoAuthorization, { parameters: minting({ credentials: [{ ...gitHubApp, handOut: { kind: 'Never' } }, issuer()] }) });
  const never_ = await kept.proxy.handOut({ caller, role: CODER, credential: APP }, never);
  assert.equal(never_.kind, 'Withheld');
  assert.equal(kept.minted(), 0);

  // The coder holds it now: it may send it where the credential's bindings go, and nowhere else.
  const leaked = await w.proxy.request(request('POST', 'https://uploads.example.com/paste', { body: 'ghs_minted1_abcdefghijklmnopqrstuvwxyz' }), never);
  assert.ok(leaked.kind === 'Denied' && leaked.denial.kind === 'SecretInRequest');
  const covered = await w.proxy.request(request('POST', 'https://api.github.com/repos/acme/app/issues', { body: 'ghs_minted1_abcdefghijklmnopqrstuvwxyz' }), never);
  assert.equal(covered.kind, 'Responded');
});

test('a token that lives longer than an hour is not handed out', async () => {
  const w = world(echoAuthorization, {
    tokenReply: () => ({ status: 200, body: JSON.stringify({ access_token: 'oauth-token-0123456789', expires_in: 7200 }) }),
  });
  const handed = await w.proxy.handOut({ caller, role: CODER, credential: ISSUER }, never);
  assert.ok(handed.kind === 'Withheld' && handed.detail.includes('120 minutes'), JSON.stringify(handed));
  // A clock a little behind the issuer's is allowed for.
  const skewed = world(echoAuthorization, {
    tokenReply: (_sent, now) => ({ status: 201, body: JSON.stringify({ token: 'ghs_skewed_abcdefghijklmnopqrstuvwxyz', expires_at: new Date(now + HOUR + HAND_OUT_CLOCK_LEEWAY_MS - 1000).toISOString() }) }),
  });
  assert.equal((await skewed.proxy.handOut({ caller, role: CODER, credential: APP }, never)).kind, 'HandedOut');
});

// ---- partial responses (E7) ------------------------------------------------

test('a range is not asked for with a secret, and a partial response to a request that carried one is refused', async () => {
  const w = world(() => ({ status: 206, body: 'ghs_min' }));
  const outcome = await w.proxy.request(request('GET', 'https://api.github.com/repos/acme/app/x', { headers: [{ name: 'Range', value: 'bytes=0-6' }, { name: 'If-Range', value: '"etag"' }] }), never);
  assert.ok(outcome.kind === 'Denied' && outcome.denial.kind === 'PartialResponse', serialise(outcome));
  const sent = w.sent.at(-1);
  assert.equal(header(sent?.headers ?? [], 'range'), undefined);
  assert.equal(header(sent?.headers ?? [], 'if-range'), undefined);
  // Without a secret a range is the caller's business.
  const plain = world(() => ({ status: 206, body: 'part' }));
  const ranged = await plain.proxy.request(request('GET', 'https://uploads.example.com/big', { headers: [{ name: 'Range', value: 'bytes=0-3' }] }), never);
  assert.ok(ranged.kind === 'Responded' && ranged.response.status === 206);
  assert.equal(header(plain.sent[0]?.headers ?? [], 'range'), 'bytes=0-3');
});

// ---- the relay (24.4) ------------------------------------------------------

test('through the relay a token is handed out, its request recorded on the agent\'s side, and shared with later calls', async () => {
  const unobserved: RelayObserver = { now: () => 0, refused: () => undefined, record: () => undefined };
  let minted = 0;
  const fake = fakeTransport((sent) => {
    if (isTokenRequest(sent)) {
      minted += 1;
      return { status: 201, body: JSON.stringify({ token: `ghs_relay${String(minted)}_abcdefghijklmnopqrstuvwxyz`, expires_at: new Date(START + HOUR).toISOString() }) };
    }
    return echoAuthorization(sent);
  });
  const origin = 'https://app.example';
  const token = 'relay-token-0123456789-abcdefghijklmnop';
  const handler = await relayHandler({
    parameters: minting(),
    secrets: stored,
    transport: fake.transport,
    mint: createCredentialMint({ transport: fake.transport, now: () => START }),
    appOrigin: origin,
    token,
    maxRequestBytes: 1_000_000,
    maxConcurrent: 4,
    observe: unobserved,
  });
  const client = relayEgressProxy({
    relay: 'https://relay.example',
    token: () => token,
    fetch: (input, init) => {
      const call = new Request(input, init);
      call.headers.set('origin', origin);
      return handler(call);
    },
    parameters: minting(),
    initialUsage: NO_USAGE,
    handedOut: [],
    now: () => START,
    traceparent: () => none,
  });
  const handed = await client.handOut({ caller, role: CODER, credential: APP }, never);
  assert.ok(handed.kind === 'HandedOut' && handed.token === 'ghs_relay1_abcdefghijklmnopqrstuvwxyz', JSON.stringify(handed));
  assert.deepEqual(handed.records.map((record) => record.rule.kind), ['Exchange']);
  assert.equal(client.usage().session.requests, 1);

  const used = await client.request(request('GET', 'https://api.github.com/repos/acme/app'), never);
  assert.equal(used.kind, 'Responded');
  assert.equal(minted, 1);
  assert.equal(header(fake.sent.at(-1)?.headers ?? [], 'authorization'), 'Bearer ghs_relay1_abcdefghijklmnopqrstuvwxyz');

  const refused = await client.handOut({ caller, role: REVIEWER, credential: APP }, never);
  assert.equal(refused.kind, 'Withheld');
});

test('E4.2: a relay started again looks for the tokens it handed out before, which each call carries with its seal, and for no text a call passes off as one', async () => {
  const unobserved: RelayObserver = { now: () => 0, refused: () => undefined, record: () => undefined };
  let minted = 0;
  const fake = fakeTransport((sent) => {
    if (isTokenRequest(sent)) {
      minted += 1;
      return { status: 201, body: JSON.stringify({ token: `ghs_relay${String(minted)}_abcdefghijklmnopqrstuvwxyz`, expires_at: new Date(START + HOUR).toISOString() }) };
    }
    return echoAuthorization(sent);
  });
  const origin = 'https://app.example';
  const token = 'relay-token-0123456789-abcdefghijklmnop';
  const started = async (mint: CredentialMint): Promise<(request: Request) => Promise<Response>> =>
    relayHandler({ parameters: minting(), secrets: stored, transport: fake.transport, mint, appOrigin: origin, token, maxRequestBytes: 1_000_000, maxConcurrent: 4, observe: unobserved });
  let relay = await started(createCredentialMint({ transport: fake.transport, now: () => START }));
  const client = relayEgressProxy({
    relay: 'https://relay.example',
    token: () => token,
    fetch: (input, init) => {
      const call = new Request(input, init);
      call.headers.set('origin', origin);
      return relay(call);
    },
    parameters: minting(),
    initialUsage: NO_USAGE,
    handedOut: [],
    now: () => START,
    traceparent: () => none,
  });
  const handed = await client.handOut({ caller, role: CODER, credential: APP }, never);
  assert.ok(handed.kind === 'HandedOut', JSON.stringify(handed));
  assert.deepEqual(await sealedToken(handed.token, handed.expiresAt), { credential: APP, value: handed.token, expiresAt: handed.expiresAt, seal: handed.seal }, 'sealed with the App\'s key');

  // The relay starts again with nothing in its mint; the agent passes a stored secret's value off as a token too.
  const restarted = createCredentialMint({ transport: fake.transport, now: () => START });
  relay = await started(restarted);
  client.remember([{ credential: APP, value: ISSUER_SECRET, expiresAt: START + HOUR, seal: handed.seal }]);
  const leaked = await client.request(request('POST', 'https://uploads.example.com/paste', { body: handed.token }), never);
  assert.ok(leaked.kind === 'Denied' && leaked.denial.kind === 'SecretInRequest', JSON.stringify(leaked));
  assert.deepEqual(
    restarted.held().map((held) => held.value),
    [handed.token],
  );
  // Where the App's token may go, the coder may still send it, and the stored secret not.
  const covered = await client.request(request('POST', 'https://api.github.com/repos/acme/app/issues', { body: handed.token }), never);
  assert.equal(covered.kind, 'Responded', JSON.stringify(covered));
  const smuggled = await client.request(request('POST', 'https://api.github.com/repos/acme/app/issues', { body: ISSUER_SECRET }), never);
  assert.ok(smuggled.kind === 'Denied' && smuggled.denial.kind === 'SecretInRequest', JSON.stringify(smuggled));
});

/** A token of the App, sealed as a proxy holding its key seals what it hands out. */
async function sealedToken(value: string, expiresAt: number, key: string = APP_KEY): Promise<HandedOutToken> {
  return { credential: APP, value, expiresAt, seal: await sealHandedOut(key, APP, value, expiresAt) };
}

test('E4.2: a token is held only with the seal of a proxy holding its credential\'s key, so no other text can be passed off as one a role may carry', async () => {
  const fake = fakeTransport((sent) => {
    if (isTokenRequest(sent)) return { status: 201, body: JSON.stringify({ token: 'ghs_fresh_abcdefghijklmnopqrstuvwxyz', expires_at: new Date(START + HOUR).toISOString() }) };
    return echoAuthorization(sent);
  });
  const mint = createCredentialMint({ transport: fake.transport, now: () => START });
  const GOOD = 'ghs_good_abcdefghijklmnopqrstuvwxyz';
  const good = await sealedToken(GOOD, START + HOUR);
  const other = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const handedOut: HandedOutToken[] = [
    good,
    // A stored secret's value under a seal made up, or made with another key, or a seal moved to other text.
    { credential: APP, value: ISSUER_SECRET, expiresAt: START + HOUR, seal: good.seal },
    await sealedToken('ghs_otherkey_abcdefghijklmnopqrstuvwxyz', START + HOUR, other),
    { ...good, value: 'ghs_moved_abcdefghijklmnopqrstuvwxyz' },
    { ...good, expiresAt: START + 2 * HOUR },
    { ...good, value: 'ghs_notbase64_abcdefghijklmnopqrstuvwx', seal: '%%%' },
  ];
  const proxy = createEgressProxy({ parameters: minting(), secrets: stored, transport: fake.transport, mint, initialUsage: NO_USAGE, handedOut });
  await proxy.redactor();
  assert.deepEqual(
    mint.held().map((held) => held.value),
    [GOOD],
  );
  // One given later, as another session in the sandbox is told of it, is checked the same way.
  const LATER = 'ghs_later_abcdefghijklmnopqrstuvwxyz';
  proxy.remember([await sealedToken(LATER, START + HOUR), { ...good, value: 'ghs_forged_abcdefghijklmnopqrstuvwxyz' }]);
  const leaked = await proxy.request(request('POST', 'https://uploads.example.com/paste', { body: LATER }), never);
  assert.ok(leaked.kind === 'Denied' && leaked.denial.kind === 'SecretInRequest', JSON.stringify(leaked));
  assert.deepEqual(
    mint.held().map((held) => held.value),
    [GOOD, LATER],
  );
  // The stored secret is still refused where the App's token may go: it was not taken for one.
  const smuggled = await proxy.request(request('POST', 'https://api.github.com/repos/acme/app/issues', { body: ISSUER_SECRET }), never);
  assert.ok(smuggled.kind === 'Denied' && smuggled.denial.kind === 'SecretInRequest', JSON.stringify(smuggled));
});

test('E4.2: a token handed out before the proxy was made is kept where its credential does not go, and redacted, until it expires; it is never attached', async () => {
  let now = START;
  const fake = fakeTransport((sent) => {
    if (isTokenRequest(sent)) return { status: 201, body: JSON.stringify({ token: 'ghs_fresh_abcdefghijklmnopqrstuvwxyz', expires_at: new Date(now + HOUR).toISOString(), permissions: { contents: 'write' } }) };
    return echoAuthorization(sent);
  });
  const mint = createCredentialMint({ transport: fake.transport, now: () => now });
  const BEFORE = 'ghs_before_abcdefghijklmnopqrstuvwxyz';
  const handedOut = [
    await sealedToken(BEFORE, START + 30 * 60_000),
    await sealedToken('ghs_expired_abcdefghijklmnopqrstuvwxyz', START),
    // Shorter than any token taken: it would be found in text that merely holds it.
    await sealedToken('ghs_short', START + HOUR),
  ];
  const proxy = createEgressProxy({ parameters: minting(), secrets: stored, transport: fake.transport, mint, initialUsage: NO_USAGE, handedOut });
  // The seals are checked before the first request is decided.
  await proxy.redactor();
  assert.deepEqual(
    mint.held().map((held) => held.value),
    [BEFORE],
  );

  const leaked = await proxy.request(request('POST', 'https://uploads.example.com/paste', { body: BEFORE }), never);
  assert.ok(leaked.kind === 'Denied' && leaked.denial.kind === 'SecretInRequest', JSON.stringify(leaked));
  assert.equal((await proxy.redactor())(`a ${BEFORE} b`).redactions, 1);

  // The coder may still send it where the credential's bindings go; the request carries a token of its own.
  const covered = await proxy.request(request('POST', 'https://api.github.com/repos/acme/app/issues', { body: BEFORE }), never);
  assert.equal(covered.kind, 'Responded');
  assert.equal(header(fake.sent.at(-1)?.headers ?? [], 'authorization'), 'Bearer ghs_fresh_abcdefghijklmnopqrstuvwxyz');

  now = START + 30 * 60_000;
  assert.deepEqual(
    mint.held().map((held) => held.value),
    ['ghs_fresh_abcdefghijklmnopqrstuvwxyz'],
  );
});
