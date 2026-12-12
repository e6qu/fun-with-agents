// OpenAI's Sign in with ChatGPT for open-source and local applications: the
// pieces of the protocol `fwa login chatgpt` speaks, apart from the network
// and the files, so that each is tested on its own.
//
// What the protocol is was read from OpenAI's documentation of the preview
// (developers.openai.com/siwc/token-sharing-open-source) as other
// implementations follow it, Eclipse Theia's `@theia/ai-chatgpt` among them:
// an authorization code grant with PKCE (RFC 7636) and OpenID Connect, no
// client secret, at auth.openai.com. A first sign-in starts with the client
// ID `dynamic_agent_client`; OpenAI registers the application as the person
// consents, and the callback names the client ID it issued, which every later
// request uses. The person may withhold the use of their plan (token sharing):
// the scopes granted then lack `CHATGPT_PLAN_SCOPES`.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { CHATGPT_BOOTSTRAP_CLIENT_ID, CHATGPT_PLAN_SCOPES, CHATGPT_RESOURCE, err, ok } from '@fwa/core';
import type { Option, Result } from '@fwa/core';

export const CHATGPT_ISSUER = 'https://auth.openai.com';
export const CHATGPT_AUTHORIZE_URL = `${CHATGPT_ISSUER}/api/accounts/authorize`;
export const CHATGPT_TOKEN_ENDPOINT = `${CHATGPT_ISSUER}/api/accounts/oauth/token`;
export const CHATGPT_DISCOVERY_URL = `${CHATGPT_ISSUER}/.well-known/openid-configuration`;
/** OpenID Connect's own scopes, `offline_access` for a refresh token, and the plan's. */
export const CHATGPT_SCOPES: readonly string[] = ['openid', 'profile', 'email', 'offline_access', ...CHATGPT_PLAN_SCOPES];
/** OpenAI takes a loopback redirect on 127.0.0.1 only, over plain HTTP: not `localhost`, not `::1`. Only the port may change between sign-ins. */
export const CALLBACK_HOST = '127.0.0.1';
export const CALLBACK_PATH = '/auth/callback';
/** The port other applications of the sign-in listen on; `--port` changes it. */
export const CALLBACK_PORT = 1455;

export function redirectUri(port: number): string {
  return `http://${CALLBACK_HOST}:${String(port)}${CALLBACK_PATH}`;
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/** What one sign-in attempt is bound to: its PKCE verifier, its state and its nonce, each fresh. */
export interface SignInAttempt {
  readonly verifier: string;
  readonly challenge: string;
  readonly state: string;
  readonly nonce: string;
}

export function newAttempt(): SignInAttempt {
  const verifier = base64Url(randomBytes(32));
  return {
    verifier,
    challenge: base64Url(createHash('sha256').update(verifier).digest()),
    state: randomBytes(16).toString('hex'),
    nonce: randomBytes(16).toString('hex'),
  };
}

/** An installation's stable name for itself, sent as `ext_agent_host_id` with every sign-in. */
export function newHostId(): string {
  return `urn:uuid:${randomUUID()}`;
}

export interface AuthorizationRequest {
  readonly attempt: SignInAttempt;
  readonly hostId: string;
  /** The client ID of an earlier sign-in from this installation, or none for a first one. */
  readonly clientId: Option<string>;
  readonly redirectUri: string;
  /** The name the consent page shows a first sign-in under. */
  readonly applicationName: string;
}

export function authorizationUrl(request: AuthorizationRequest): string {
  const url = new URL(CHATGPT_AUTHORIZE_URL);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: request.clientId.kind === 'Some' ? request.clientId.value : CHATGPT_BOOTSTRAP_CLIENT_ID,
    redirect_uri: request.redirectUri,
    scope: CHATGPT_SCOPES.join(' '),
    resource: CHATGPT_RESOURCE,
    ext_agent_host_id: request.hostId,
    code_challenge: request.attempt.challenge,
    code_challenge_method: 'S256',
    state: request.attempt.state,
    nonce: request.attempt.nonce,
  }).toString();
  if (request.clientId.kind === 'None') url.searchParams.set('agent_name_hint', request.applicationName);
  return url.toString();
}

/** A client ID as OpenAI issues one: never the bootstrap one. */
export function isIssuedClientId(value: string): boolean {
  return /^[A-Za-z0-9._-]{1,256}$/.test(value) && value !== CHATGPT_BOOTSTRAP_CLIENT_ID;
}

export type Callback = { readonly kind: 'Code'; readonly code: string; readonly clientId: string } | { readonly kind: 'Denied' };

/**
 * The browser's return to the redirect URI, as the address it was sent to:
 * what the loopback listener was asked for, or what the person pasted. It
 * must be the redirect URI, carry this attempt's state once, and name the
 * client ID a first sign-in was issued (a later one may leave it out).
 */
export function parseCallback(address: string, attempt: SignInAttempt, redirect: string, clientId: Option<string>): Result<Callback, string> {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    return err('that is not the address the browser was sent to: paste all of it, starting with http://');
  }
  const expected = new URL(redirect);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.username !== '' || url.password !== '' || url.hash !== '') {
    return err(`that is not the sign-in's callback address, ${redirect}`);
  }
  const once = (name: string): Result<string | undefined, string> => {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) return err(`the callback names ${name} more than once`);
    return ok(values[0]);
  };
  const state = once('state');
  if (!state.ok) return state;
  if (state.value !== attempt.state) return err('the callback is not for this sign-in: its state differs');
  const error = once('error');
  if (!error.ok) return error;
  if (error.value !== undefined) {
    if (error.value === 'access_denied') return ok({ kind: 'Denied' });
    const description = url.searchParams.get('error_description');
    return err(`the sign-in failed: ${error.value}${description === null ? '' : ` (${description.slice(0, 200)})`}`);
  }
  const code = once('code');
  if (!code.ok) return code;
  if (code.value === undefined || code.value === '') return err('the callback holds no authorization code');
  const named = once('client_id');
  if (!named.ok) return named;
  const issued = named.value ?? (clientId.kind === 'Some' ? clientId.value : undefined);
  if (issued === undefined || !isIssuedClientId(issued)) return err('the callback does not name the client ID OpenAI issued to this application');
  if (clientId.kind === 'Some' && issued !== clientId.value) return err('the callback names another client ID than this installation signed in with');
  return ok({ kind: 'Code', code: code.value, clientId: issued });
}

/** The form of the request that exchanges the authorization code for tokens. */
export function codeExchangeForm(callback: { readonly code: string; readonly clientId: string }, attempt: SignInAttempt, redirect: string): URLSearchParams {
  return new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: callback.clientId,
    code: callback.code,
    code_verifier: attempt.verifier,
    redirect_uri: redirect,
    resource: CHATGPT_RESOURCE,
  });
}

/** A member of a JSON object, its own. */
function member(json: unknown, name: string): unknown {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined;
  const value: unknown = Object.getOwnPropertyDescriptor(json, name)?.value;
  return value;
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export interface SignInTokens {
  readonly refreshToken: string;
  readonly idToken: string;
  readonly scopes: readonly string[];
}

/**
 * The token endpoint's answer to the code: a refresh token, which is what is
 * kept, an ID token, which says who signed in, and the scopes granted, which
 * must include the plan's. The access token is not kept: the egress proxy gets
 * its own from the refresh token.
 */
export function parseTokenAnswer(status: number, text: string): Result<SignInTokens, string> {
  const json = readJson(text);
  if (status !== 200) {
    const code = member(json, 'error');
    const description = member(json, 'error_description');
    const said = typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? ` (error ${code}${typeof description === 'string' ? `: ${description.slice(0, 200)}` : ''})` : '';
    return err(`the token endpoint answered ${String(status)}${said}`);
  }
  const type = member(json, 'token_type');
  if (typeof type !== 'string' || type.toLowerCase() !== 'bearer') return err('the token endpoint did not answer with a bearer token');
  if (typeof member(json, 'access_token') !== 'string') return err('the token endpoint\'s answer holds no access token');
  const refreshToken = member(json, 'refresh_token');
  if (typeof refreshToken !== 'string' || refreshToken.length < 16 || /[\0\r\n]/.test(refreshToken)) return err('the token endpoint\'s answer holds no refresh token');
  const idToken = member(json, 'id_token');
  if (typeof idToken !== 'string') return err('the token endpoint\'s answer holds no ID token');
  const scope = member(json, 'scope');
  if (typeof scope !== 'string') return err('the token endpoint\'s answer does not say which scopes were granted');
  return ok({ refreshToken, idToken, scopes: scope.split(' ').filter((entry) => entry !== '') });
}

/** The plan scopes a grant lacks: those the person did not allow. */
export function missingPlanScopes(scopes: readonly string[]): readonly string[] {
  return CHATGPT_PLAN_SCOPES.filter((wanted) => !scopes.includes(wanted));
}

export interface Identity {
  readonly subject: string;
  /** Empty when the ID token gives none. */
  readonly email: string;
}

/**
 * Who signed in, from the ID token's claims: issued by OpenAI, to this
 * client, for this attempt's nonce, and not expired. Its signature is not
 * checked: it came straight from the token endpoint over TLS, which OpenID
 * Connect Core 1.0 (3.1.3.7, item 6) lets stand in for the signature.
 */
export function identityOf(idToken: string, clientId: string, nonce: string, nowMs: number): Result<Identity, string> {
  const parts = idToken.split('.');
  const payload = parts.length === 3 ? parts[1] : undefined;
  if (payload === undefined) return err('the ID token is not a JSON Web Token');
  const claims = readJson(Buffer.from(payload, 'base64url').toString('utf8'));
  if (member(claims, 'iss') !== CHATGPT_ISSUER) return err('the ID token was not issued by OpenAI');
  const audience = member(claims, 'aud');
  const audiences = Array.isArray(audience) ? audience : [audience];
  if (!audiences.includes(clientId)) return err('the ID token is not for this client');
  if (member(claims, 'nonce') !== nonce) return err('the ID token is not for this sign-in: its nonce differs');
  const expires = member(claims, 'exp');
  if (typeof expires !== 'number' || expires * 1000 <= nowMs) return err('the ID token has expired');
  const subject = member(claims, 'sub');
  if (typeof subject !== 'string' || subject === '') return err('the ID token names no subject');
  const email = member(claims, 'email');
  return ok({ subject, email: typeof email === 'string' ? email : '' });
}

/** Where tokens are revoked, from OpenAI's OpenID Connect discovery document, if it names one. */
export function revocationEndpoint(text: string): Option<string> {
  const endpoint = member(readJson(text), 'revocation_endpoint');
  return typeof endpoint === 'string' && endpoint.startsWith(`${CHATGPT_ISSUER}/`) ? { kind: 'Some', value: endpoint } : { kind: 'None' };
}
