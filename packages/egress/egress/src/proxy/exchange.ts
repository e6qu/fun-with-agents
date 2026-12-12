// The proxy's own request for a minted credential's token, and what it makes
// of the answer (design 24.3). Only the proxy makes this request: no rule may
// let a caller reach a credential's token endpoint (`checkEgressParameters`).
//
// Nothing of an answer that is refused is passed on but its status and, for
// OAuth, its error code: the body of a token endpoint's answer may hold the
// token, or echo what was sent to it, and the reason a token could not be had
// is shown to the agent.

import { absurd, err, ok, toBase64, utf8Encode } from '@fwa/core';
import type { HttpHeader, HttpMethod, HttpsUrl, MintedCredential, Result } from '@fwa/core';
import { formatHttpsUrl, isHeaderValue } from '../pure/index.ts';

/** A token as the proxy holds it: its value, and when it stops working, in milliseconds since the epoch. */
export interface MintedToken {
  readonly value: string;
  readonly expiresAt: number;
}

/**
 * The shortest token taken. A token is looked for in every request and
 * response, and redacted wherever it is found: a short one would be found in
 * text that merely happens to hold it.
 */
export const MIN_MINTED_TOKEN_LENGTH = 16;

/** The largest answer from a token endpoint that is read. A token answer is a few hundred bytes. */
export const EXCHANGE_RESPONSE_LIMIT = 65_536;

/** What the proxy names itself as to a token endpoint. GitHub refuses a request without a User-Agent. */
const USER_AGENT = 'fwa-egress-proxy';

export interface ExchangeRequest {
  readonly method: HttpMethod;
  readonly url: HttpsUrl;
  readonly headers: readonly HttpHeader[];
  readonly body: Uint8Array;
  /** Its size as its record counts it: the URL and the body, without the secret it carries (as `requestSize`). */
  readonly countedBytes: number;
}

/** `text` as application/x-www-form-urlencoded writes a name or a value. */
function formEncode(text: string): string {
  const form = new URLSearchParams();
  form.set('v', text);
  return form.toString().slice('v='.length);
}

function formBody(pairs: readonly (readonly [string, string])[]): string {
  return pairs.map(([name, value]) => `${formEncode(name)}=${formEncode(value)}`).join('&');
}

/**
 * The request for a token. `input` is the value of the credential's input
 * secret; `assertion` is the JSON Web Token signed with it, for a GitHub App
 * (empty for any other credential).
 */
export function exchangeRequest(credential: MintedCredential, input: string, assertion: string): ExchangeRequest {
  switch (credential.kind) {
    case 'GitHubAppInstallation': {
      const url: HttpsUrl = { host: credential.apiHost, path: `/app/installations/${credential.installationId}/access_tokens`, query: '' };
      const permissions: { [name: string]: string } = {};
      for (const permission of credential.permissions) permissions[permission.name] = permission.access;
      const body = utf8Encode(JSON.stringify({ repositories: credential.repositories, permissions }));
      return {
        method: 'POST',
        url,
        headers: [
          { name: 'Authorization', value: `Bearer ${assertion}` },
          { name: 'Accept', value: 'application/vnd.github+json' },
          { name: 'X-GitHub-Api-Version', value: '2022-11-28' },
          { name: 'Content-Type', value: 'application/json' },
          { name: 'User-Agent', value: USER_AGENT },
        ],
        body,
        countedBytes: utf8Encode(formatHttpsUrl(url)).length + body.length,
      };
    }
    case 'OAuthClientCredentials': {
      const shared: (readonly [string, string])[] = [['grant_type', 'client_credentials']];
      if (credential.scopes.length > 0) shared.push(['scope', credential.scopes.join(' ')]);
      const counted = credential.clientAuthentication === 'Body' ? [...shared, ['client_id', credential.clientId] as const] : shared;
      const pairs = credential.clientAuthentication === 'Body' ? [...counted, ['client_secret', input] as const] : counted;
      const headers: HttpHeader[] = [
        { name: 'Content-Type', value: 'application/x-www-form-urlencoded' },
        { name: 'Accept', value: 'application/json' },
        { name: 'User-Agent', value: USER_AGENT },
      ];
      // RFC 6749 2.3.1: the client ID and secret are form-encoded before they are put in Basic.
      if (credential.clientAuthentication === 'Basic') {
        headers.push({ name: 'Authorization', value: `Basic ${toBase64(utf8Encode(`${formEncode(credential.clientId)}:${formEncode(input)}`))}` });
      }
      return {
        method: 'POST',
        url: credential.tokenUrl,
        headers,
        body: utf8Encode(formBody(pairs)),
        countedBytes: utf8Encode(formatHttpsUrl(credential.tokenUrl)).length + utf8Encode(formBody(counted)).length,
      };
    }
    default:
      return absurd(credential);
  }
}

function parsedJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
}

/** A member of a JSON object, its own and not one it inherits. */
function field(json: unknown, name: string): unknown {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined;
  const member: unknown = Object.getOwnPropertyDescriptor(json, name)?.value;
  return member;
}

/** Why GitHub refused, by what its documentation says each status means for this request. */
function gitHubRefusal(status: number): string {
  switch (status) {
    case 401:
      return 'GitHub did not accept the App\'s signed token: check the App ID and the private key';
    case 403:
      return 'GitHub forbade it';
    case 404:
      return 'GitHub knows no such installation of the App';
    case 422:
      return 'GitHub refused the repositories or permissions asked for: the installation must have every one';
    default:
      return 'GitHub did not give one';
  }
}

/** An OAuth error code (RFC 6749 5.2), when it is one of the plain words the registered codes are. */
function oauthErrorCode(body: Uint8Array): string {
  const code = field(parsedJson(body), 'error');
  return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? ` (error ${code})` : '';
}

function usableToken(value: unknown): Result<string, string> {
  if (typeof value !== 'string') return err('the answer holds no token');
  if (value.length < MIN_MINTED_TOKEN_LENGTH) return err(`the token is shorter than ${String(MIN_MINTED_TOKEN_LENGTH)} characters`);
  if (!isHeaderValue(value) || /[\0\r\n]/.test(value)) return err('the token holds a character a header cannot carry');
  return ok(value);
}

/** The longest lifetime read, in seconds: ten digits, about 317 years, so that the time it ends is whole milliseconds. */
const LONGEST_LIFETIME_S = 9_999_999_999;

/** A positive whole number of seconds, written as a JSON number or, as some servers do, as a string of digits. */
function seconds(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && /^[0-9]{1,10}$/.test(value) ? Number(value) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 && parsed <= LONGEST_LIFETIME_S ? parsed : undefined;
}

/** The token in a token endpoint's answer, received at `receivedAt` (ms since the epoch), or why there is none. */
export function exchangeToken(credential: MintedCredential, status: number, body: Uint8Array, receivedAt: number): Result<MintedToken, string> {
  switch (credential.kind) {
    case 'GitHubAppInstallation': {
      if (status !== 201) return err(`the token endpoint answered ${String(status)}: ${gitHubRefusal(status)}`);
      const json = parsedJson(body);
      const token = usableToken(field(json, 'token'));
      if (!token.ok) return token;
      const expiresText = field(json, 'expires_at');
      const expiresAt = typeof expiresText === 'string' ? Date.parse(expiresText) : Number.NaN;
      if (!Number.isFinite(expiresAt)) return err('the answer does not say when the token expires');
      if (expiresAt <= receivedAt) return err('the token had expired when it arrived');
      return ok({ value: token.value, expiresAt });
    }
    case 'OAuthClientCredentials': {
      if (status !== 200) return err(`the token endpoint answered ${String(status)}${oauthErrorCode(body)}`);
      const json = parsedJson(body);
      const token = usableToken(field(json, 'access_token'));
      if (!token.ok) return token;
      const stated = field(json, 'expires_in');
      if (stated === undefined) return ok({ value: token.value, expiresAt: receivedAt + credential.unstatedLifetimeMs });
      const lifetime = seconds(stated);
      if (lifetime === undefined) return err(`the answer's expires_in is not a whole number of seconds from 1 to ${String(LONGEST_LIFETIME_S)}`);
      return ok({ value: token.value, expiresAt: receivedAt + lifetime * 1000 });
    }
    default:
      return absurd(credential);
  }
}
