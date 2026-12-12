// The pieces of Sign in with ChatGPT that `fwa login chatgpt` speaks (24.4):
// the authorization request, the callback, the token answer and the ID token.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { none, some } from '@fwa/core';
import { authorizationUrl, identityOf, missingPlanScopes, newAttempt, parseCallback, parseTokenAnswer, redirectUri, revocationEndpoint } from '../src/sign-in/chatgpt-protocol.ts';

const attempt = newAttempt();
const redirect = redirectUri(1455);
const CLIENT = 'oaiapp_0123456789';
const callback = (query: string): string => `${redirect}?${query}`;

test('24.4: a first sign-in asks with the bootstrap client ID and the application\'s name; a later one with the client ID it was issued', () => {
  const first = new URL(authorizationUrl({ attempt, hostId: 'urn:uuid:x', clientId: none, redirectUri: redirect, applicationName: 'fwa' })).searchParams;
  assert.equal(first.get('client_id'), 'dynamic_agent_client');
  assert.equal(first.get('agent_name_hint'), 'fwa');
  assert.equal(first.get('code_challenge'), attempt.challenge);
  assert.notEqual(attempt.challenge, attempt.verifier);
  const later = new URL(authorizationUrl({ attempt, hostId: 'urn:uuid:x', clientId: some(CLIENT), redirectUri: redirect, applicationName: 'fwa' })).searchParams;
  assert.equal(later.get('client_id'), CLIENT);
  assert.equal(later.get('agent_name_hint'), null);
  assert.equal(redirect, 'http://127.0.0.1:1455/auth/callback');
});

test('24.4: only this attempt\'s callback, once, with an issued client ID, is taken', () => {
  const state = attempt.state;
  assert.deepEqual(parseCallback(callback(`code=abc&state=${state}&client_id=${CLIENT}`), attempt, redirect, none), { ok: true, value: { kind: 'Code', code: 'abc', clientId: CLIENT } });
  // A later sign-in may be called back without the client ID: it is the one it was issued.
  assert.deepEqual(parseCallback(callback(`code=abc&state=${state}`), attempt, redirect, some(CLIENT)), { ok: true, value: { kind: 'Code', code: 'abc', clientId: CLIENT } });
  assert.deepEqual(parseCallback(callback(`error=access_denied&state=${state}`), attempt, redirect, none), { ok: true, value: { kind: 'Denied' } });
  const refused = [
    parseCallback('abc', attempt, redirect, none),
    parseCallback(callback(`code=abc&state=other&client_id=${CLIENT}`), attempt, redirect, none),
    parseCallback(callback(`code=abc&state=${state}&state=${state}&client_id=${CLIENT}`), attempt, redirect, none),
    parseCallback(callback(`code=abc&state=${state}`), attempt, redirect, none),
    parseCallback(callback(`code=abc&state=${state}&client_id=dynamic_agent_client`), attempt, redirect, none),
    parseCallback(callback(`code=abc&state=${state}&client_id=oaiapp_other`), attempt, redirect, some(CLIENT)),
    parseCallback(`http://localhost:1455/auth/callback?code=abc&state=${state}&client_id=${CLIENT}`, attempt, redirect, none),
    parseCallback(`http://127.0.0.1:1455/elsewhere?code=abc&state=${state}&client_id=${CLIENT}`, attempt, redirect, none),
    parseCallback(callback(`error=server_error&state=${state}`), attempt, redirect, none),
  ];
  for (const [index, result] of refused.entries()) assert.equal(result.ok, false, `case ${String(index)}`);
});

test('24.4: the token answer must give a refresh token and an ID token, and says which plan scopes were withheld', () => {
  const answer = { access_token: 'at', token_type: 'Bearer', refresh_token: 'rt_0123456789abcdef', id_token: 'a.b.c', scope: 'openid offline_access resource.invoke chatgpt.tokens.use.direct', expires_in: 3600 };
  const parsed = parseTokenAnswer(200, JSON.stringify(answer));
  assert.ok(parsed.ok);
  assert.deepEqual(missingPlanScopes(parsed.value.scopes), []);
  assert.deepEqual(missingPlanScopes(['openid', 'resource.invoke']), ['chatgpt.tokens.use.direct']);
  assert.equal(parseTokenAnswer(200, JSON.stringify({ ...answer, refresh_token: undefined })).ok, false);
  assert.equal(parseTokenAnswer(200, JSON.stringify({ ...answer, id_token: undefined })).ok, false);
  const refused = parseTokenAnswer(400, JSON.stringify({ error: 'invalid_grant', error_description: 'code used' }));
  assert.deepEqual(refused, { ok: false, error: 'the token endpoint answered 400 (error invalid_grant: code used)' });
});

test('24.4: the ID token must be OpenAI\'s, for this client and this attempt, and not expired', () => {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = 1_800_000_000_000;
  const claims = { iss: 'https://auth.openai.com', aud: [CLIENT], sub: 'user-1', email: 'a@example.com', nonce: attempt.nonce, exp: now / 1000 + 60 };
  const token = (overrides: object): string => `${part({ alg: 'RS256' })}.${part({ ...claims, ...overrides })}.sig`;
  assert.deepEqual(identityOf(token({}), CLIENT, attempt.nonce, now), { ok: true, value: { subject: 'user-1', email: 'a@example.com' } });
  for (const wrong of [{ iss: 'https://example.com' }, { aud: 'oaiapp_other' }, { nonce: 'other' }, { exp: now / 1000 - 1 }, { sub: '' }]) {
    assert.equal(identityOf(token(wrong), CLIENT, attempt.nonce, now).ok, false, JSON.stringify(wrong));
  }
  assert.equal(identityOf('not a token', CLIENT, attempt.nonce, now).ok, false);
});

test('24.4: a revocation endpoint is taken only from OpenAI\'s own host', () => {
  assert.deepEqual(revocationEndpoint(JSON.stringify({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' })), some('https://auth.openai.com/oauth/revoke'));
  assert.deepEqual(revocationEndpoint(JSON.stringify({ revocation_endpoint: 'https://evil.example/revoke' })), none);
  assert.deepEqual(revocationEndpoint('{}'), none);
});
