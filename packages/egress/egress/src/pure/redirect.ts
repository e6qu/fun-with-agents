// Redirects as a pure step (design 24.2, E3). Given a response, this computes
// the request a redirect asks for and nothing more: the caller hands that
// request to `decideHop`, where it is judged like any other.

import { err, ok } from '@fwa/core';
import type { EgressDenial, EgressRequest, HttpHeader, HttpMethod, HttpsUrl, Result } from '@fwa/core';
import { headerValue, withoutHeaders } from './headers.ts';
import { hasScheme, parseHttpsUrl } from './url.ts';

export type RedirectStep =
  /** Not a redirect status, or no `Location`: the response is the answer. */
  | { readonly kind: 'NotRedirect' }
  | { readonly kind: 'Follow'; readonly request: EgressRequest }
  /** The `Location` is not an HTTPS URL this proxy can send to. */
  | { readonly kind: 'Unfollowable'; readonly method: HttpMethod; readonly denial: EgressDenial };

const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];

/** True for a status that asks for a redirect, whether or not the answer says where. */
export function isRedirectStatus(status: number): boolean {
  return REDIRECT_STATUSES.includes(status);
}

/** Headers that describe a body; dropped when a redirect drops the body. */
const BODY_HEADERS: readonly string[] = ['content-encoding', 'content-language', 'content-location', 'content-type'];

/** Credentials the caller supplied for one host; never carried to another. */
const CREDENTIAL_HEADERS: readonly string[] = ['authorization', 'cookie', 'proxy-authorization'];

function trimOptionalSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text.charAt(start) === ' ' || text.charAt(start) === '\t')) start += 1;
  while (end > start && (text.charAt(end - 1) === ' ' || text.charAt(end - 1) === '\t')) end -= 1;
  return text.slice(start, end);
}

/** Resolves a `Location` value against the URL that was requested (RFC 3986 section 5). */
export function resolveLocation(base: HttpsUrl, location: string): Result<HttpsUrl, EgressDenial> {
  const reference = trimOptionalSpace(location);
  if (reference === '') return err({ kind: 'MalformedUrl', url: location, detail: 'the redirect location is empty' });
  if (reference.startsWith('#')) return ok(base);
  const origin = `https://${base.host}`;
  let absolute: string;
  if (hasScheme(reference)) absolute = reference;
  else if (reference.startsWith('//')) absolute = `https:${reference}`;
  else if (reference.startsWith('/')) absolute = `${origin}${reference}`;
  else if (reference.startsWith('?')) absolute = `${origin}${base.path}${reference}`;
  else absolute = `${origin}${base.path.slice(0, base.path.lastIndexOf('/') + 1)}${reference}`;
  const parsed = parseHttpsUrl(absolute);
  if (parsed.ok) return parsed;
  // Report the location as the server gave it, not as it was completed here.
  if (parsed.error.kind === 'MalformedUrl') return err({ ...parsed.error, url: reference });
  if (parsed.error.kind === 'NotHttps') return err({ kind: 'NotHttps', url: reference });
  return parsed;
}

/**
 * The method and body a redirect leads to, as WHATWG fetch defines it: 303
 * turns everything but GET and HEAD into a GET without a body; 301 and 302
 * turn a POST into a GET without a body; 307 and 308 keep both.
 */
function dropsBody(status: number, method: HttpMethod): boolean {
  if (status === 303) return method !== 'GET' && method !== 'HEAD';
  return (status === 301 || status === 302) && method === 'POST';
}

export function redirectStep(previous: EgressRequest, status: number, responseHeaders: readonly HttpHeader[]): RedirectStep {
  if (!isRedirectStatus(status)) return { kind: 'NotRedirect' };
  const location = headerValue(responseHeaders, 'location');
  if (location.kind === 'None') return { kind: 'NotRedirect' };
  const toGet = dropsBody(status, previous.method);
  const method: HttpMethod = toGet ? 'GET' : previous.method;
  const url = resolveLocation(previous.url, location.value);
  if (!url.ok) return { kind: 'Unfollowable', method, denial: url.error };
  let headers = previous.headers;
  if (toGet) headers = withoutHeaders(headers, BODY_HEADERS);
  if (url.value.host !== previous.url.host) headers = withoutHeaders(headers, CREDENTIAL_HEADERS);
  return {
    kind: 'Follow',
    request: {
      caller: previous.caller,
      role: previous.role,
      method,
      url: url.value,
      headers,
      body: toGet ? { kind: 'NoBody' } : previous.body,
    },
  };
}
