// HTTPS URL parsing for the egress proxy (design 24.2, E2). Hand-written, so the
// pure code depends on no host URL parser and so that what the rules are checked
// against is exactly what is sent.
//
// The normalisation rule (the form a rule's path prefix is compared with):
//
//   1. Only printable ASCII is accepted; a backslash anywhere is refused.
//   2. The scheme must be `https` (any case). Another scheme is `NotHttps`.
//   3. The authority has no userinfo, no port other than a literal `443`, and no
//      IP literal: bracketed IPv6, dotted IPv4, and any host whose last label is
//      a number in decimal, octal or hex (`2130706433`, `0x7f.1`, `127.1`).
//      The host is lower-cased and must be a `HostName`.
//   4. The path may contain only RFC 3986 path characters. Each `%XX` is
//      decoded once when it stands for an unreserved character (letters,
//      digits, `-._~`), so `%2e%2e` becomes `..` BEFORE dot segments are
//      resolved. Any other `%XX` is kept, with its hex digits upper-cased.
//      `%2F`, `%5C` and encoded control characters are refused: servers disagree
//      on whether they separate segments.
//   5. `.` and `..` segments are resolved. A `..` that would leave the root is
//      refused, as is an empty segment (`//`) and a dot segment carrying
//      parameters (`..;x`, or `..%3Bx`), because servers disagree on those too.
//   6. The query is kept verbatim. The fragment is dropped.
//
// Anything ambiguous is `MalformedUrl`; nothing is repaired.

import { err, HostName, ok } from '@fwa/core';
import type { EgressDenial, HttpsUrl, Result } from '@fwa/core';

function malformed(url: string, detail: string): Result<never, EgressDenial> {
  return err({ kind: 'MalformedUrl', url, detail });
}

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
const HEX_PAIR = /^[0-9A-Fa-f]{2}$/;
const UNRESERVED = /^[A-Za-z0-9._~-]$/;
/** RFC 3986 `pchar` without percent-encoding, plus the segment separator. */
const PATH_CHARACTER = /^[A-Za-z0-9._~!$&'()*+,;=:@/-]$/;
const DECIMAL = /^[0-9]+$/;
const HEXADECIMAL = /^0[xX][0-9A-Fa-f]*$/;

/** True when `text` starts with a URL scheme, whatever the scheme is. */
export function hasScheme(text: string): boolean {
  return SCHEME.test(text);
}

function firstIndexOfAny(text: string, characters: string): number {
  for (let i = 0; i < text.length; i++) {
    if (characters.includes(text.charAt(i))) return i;
  }
  return text.length;
}

/**
 * The check a URL parser applies before treating a host as an IPv4 address:
 * the last label is a number. Such a host is never a DNS name here.
 */
function endsInNumber(host: string): boolean {
  const labels = host.split('.');
  if (labels.length > 1 && labels[labels.length - 1] === '') labels.pop();
  const last = labels[labels.length - 1];
  if (last === undefined) return false;
  return DECIMAL.test(last) || HEXADECIMAL.test(last);
}

/**
 * Normalises a path by rules 4 and 5 above. The error is a description of what
 * was refused; it never quotes the input.
 */
export function normalisePath(path: string): Result<string, string> {
  if (!path.startsWith('/')) return err('the path does not start with "/"');
  let decoded = '';
  for (let i = 0; i < path.length; i++) {
    const character = path.charAt(i);
    if (character !== '%') {
      if (!PATH_CHARACTER.test(character)) return err('the path contains a character that must be percent-encoded');
      decoded += character;
      continue;
    }
    const pair = path.slice(i + 1, i + 3);
    if (!HEX_PAIR.test(pair)) return err('the path contains a malformed percent-encoding');
    const code = Number.parseInt(pair, 16);
    const plain = String.fromCharCode(code);
    if (code === 0x2f || code === 0x5c) return err('the path contains an encoded slash');
    if (code < 0x20 || code === 0x7f) return err('the path contains an encoded control character');
    decoded += UNRESERVED.test(plain) ? plain : `%${pair.toUpperCase()}`;
    i += 2;
  }
  const segments = decoded.split('/').slice(1);
  const out: string[] = [];
  let directory = false;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index] ?? '';
    const last = index === segments.length - 1;
    directory = false;
    if (segment === '') {
      if (!last) return err('the path contains an empty segment');
      directory = true;
      continue;
    }
    if (segment === '.') {
      directory = true;
      continue;
    }
    if (segment === '..') {
      if (out.length === 0) return err('the path leaves the root');
      out.pop();
      directory = true;
      continue;
    }
    // An encoded `;` counts too: a server that decodes before it strips parameters reads `..%3B` as `..;`.
    const name = segment.split(/;|%3B/)[0];
    if (name !== segment && (name === '.' || name === '..')) return err('the path contains a dot segment with parameters');
    out.push(segment);
  }
  if (out.length === 0) return ok('/');
  return ok(`/${out.join('/')}${directory ? '/' : ''}`);
}

export function parseHttpsUrl(text: string): Result<HttpsUrl, EgressDenial> {
  const scheme = SCHEME.exec(text);
  if (scheme === null) return malformed(text, 'the URL has no scheme');
  if ((scheme[1] ?? '').toLowerCase() !== 'https') return err({ kind: 'NotHttps', url: text });
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return malformed(text, 'the URL contains a character outside printable ASCII');
    if (code === 0x5c) return malformed(text, 'the URL contains a backslash');
  }
  const afterScheme = text.slice(scheme[0].length);
  if (!afterScheme.startsWith('//')) return malformed(text, 'the scheme is not followed by "//"');
  const rest = afterScheme.slice(2);
  const authorityEnd = firstIndexOfAny(rest, '/?#');
  const authority = rest.slice(0, authorityEnd);
  const tail = rest.slice(authorityEnd);

  if (authority === '') return malformed(text, 'the URL has no host');
  if (authority.includes('@')) return malformed(text, 'the URL carries userinfo');
  if (authority.includes('[') || authority.includes(']')) return malformed(text, 'the host is an IP literal');
  const colon = authority.indexOf(':');
  if (colon !== -1 && authority.slice(colon + 1) !== '443') return malformed(text, 'the URL names a port other than 443');
  const hostText = (colon === -1 ? authority : authority.slice(0, colon)).toLowerCase();
  if (hostText.includes('%')) return malformed(text, 'the host is percent-encoded');
  if (endsInNumber(hostText)) return malformed(text, 'the host is an IP literal');
  const host = HostName.parse(hostText);
  if (!host.ok) return malformed(text, 'the host is not a DNS name with at least two labels');

  const fragmentStart = tail.indexOf('#');
  const withoutFragment = fragmentStart === -1 ? tail : tail.slice(0, fragmentStart);
  const queryStart = withoutFragment.indexOf('?');
  const rawPath = queryStart === -1 ? withoutFragment : withoutFragment.slice(0, queryStart);
  const query = queryStart === -1 ? '' : withoutFragment.slice(queryStart + 1);
  const path = normalisePath(rawPath === '' ? '/' : rawPath);
  if (!path.ok) return malformed(text, path.error);
  return ok({ host: host.value, path: path.value, query });
}

/** The exact text sent to the transport: the form the rules were checked against. */
export function formatHttpsUrl(url: HttpsUrl): string {
  return `https://${url.host}${url.path}${url.query === '' ? '' : `?${url.query}`}`;
}

/**
 * True when `url` is what `parseHttpsUrl` makes of its own text. A URL that
 * arrives as parts (the relay's call, a stored event) can hold a path with dot
 * segments, or a path or query that reads differently once joined; the rules
 * would be judged on one path and the transport would send another.
 */
export function isNormalHttpsUrl(url: HttpsUrl): boolean {
  const again = parseHttpsUrl(formatHttpsUrl(url));
  return again.ok && again.value.host === url.host && again.value.path === url.path && again.value.query === url.query;
}
