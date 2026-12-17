// Header handling. Names are compared without regard to case, always.

import { none, some, utf8Encode } from '@fwa/core';
import type { HttpHeader, Option } from '@fwa/core';

// RFC 9110 and RFC 6750: the scheme is case-insensitive, followed by
// one or more spaces. Leave the token itself unchanged.
export function bearerToken(authorization: string | null): string | undefined {
  return authorization === null ? undefined : /^Bearer +(.+)$/i.exec(authorization)?.[1];
}

export function sameHeaderName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The value of the first header called `name`. */
export function headerValue(headers: readonly HttpHeader[], name: string): Option<string> {
  for (const header of headers) {
    if (sameHeaderName(header.name, name)) return some(header.value);
  }
  return none;
}

export function withoutHeaders(headers: readonly HttpHeader[], names: readonly string[]): readonly HttpHeader[] {
  return headers.filter((header) => !names.some((name) => sameHeaderName(header.name, name)));
}

/**
 * Headers that describe one connection or one message framing. The transport
 * owns both, so a caller's values are never forwarded: `Host` is always the
 * host the rules were checked against, and the transport negotiates a content
 * coding it can decode, because redaction needs the decoded body.
 */
export const CONNECTION_HEADERS: readonly string[] = [
  'accept-encoding',
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/** Response headers that described the upstream framing, which the proxy has undone. */
export const FRAMING_HEADERS: readonly string[] = [
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
];

/** The caller's headers as they may be forwarded. */
export function forwardableHeaders(headers: readonly HttpHeader[]): readonly HttpHeader[] {
  return withoutHeaders(headers, CONNECTION_HEADERS);
}

/** A response's headers as they may be returned, before redaction. */
export function returnableHeaders(headers: readonly HttpHeader[]): readonly HttpHeader[] {
  return withoutHeaders(headers, FRAMING_HEADERS);
}

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export function isHeaderName(name: string): boolean {
  return TOKEN.test(name);
}

/** A header value that cannot break out of its line: one line of bytes. */
export function isHeaderValue(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0 || code === 0x0a || code === 0x0d || code > 0xff) return false;
  }
  return true;
}

/** The position of the first header that is not a well-formed name and one-line value. */
export function malformedHeader(headers: readonly HttpHeader[]): Option<number> {
  for (let index = 0; index < headers.length; index++) {
    const header = headers[index];
    if (header === undefined) continue;
    if (!isHeaderName(header.name) || !isHeaderValue(header.value)) return some(index);
  }
  return none;
}

/** The size of a header list as counted against the byte budget: names and values. */
export function headersSize(headers: readonly HttpHeader[]): number {
  let total = 0;
  for (const header of headers) total += utf8Encode(header.name).length + utf8Encode(header.value).length;
  return total;
}
