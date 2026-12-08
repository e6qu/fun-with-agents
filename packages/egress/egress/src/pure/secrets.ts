// Secret bindings, attachment and outbound scanning (design 24.3, E5, E6).

import { none, some, toBase64, utf8Encode } from '@fwa/core';
import type {
  BindingScope,
  EgressParameters,
  EgressRequest,
  HttpHeader,
  HttpMethod,
  HttpsUrl,
  Option,
  RoleName,
  SecretAttachment,
  SecretBinding,
  SecretId,
} from '@fwa/core';
import { isHeaderValue, withoutHeaders } from './headers.ts';
import { compileSecretPatterns, findSecretInBytes, findSecretInText } from './patterns.ts';
import type { SecretPatterns, SecretValue } from './patterns.ts';
import { pathAllowed } from './rules.ts';
import { formatHttpsUrl } from './url.ts';

/** True when a binding's scope takes in a request with this method and path. */
export function scopeCovers(scope: BindingScope, method: HttpMethod, path: string): boolean {
  return scope.kind === 'Every' || (scope.methods.includes(method) && scope.paths.some((allowed) => pathAllowed(path, allowed)));
}

/** True when `binding` attaches its secret to a request of `role` with this method to this URL. */
export function bindingCovers(binding: SecretBinding, role: RoleName, method: HttpMethod, url: HttpsUrl): boolean {
  return binding.hosts.includes(url.host) && binding.roles.includes(role) && scopeCovers(binding.requests, method, url.path);
}

/**
 * The binding that covers the request's role, host, method and path: the
 * first in configuration order. `checkEgressParameters` reports configurations
 * in which two bindings could cover one request.
 */
export function selectBinding(bindings: readonly SecretBinding[], role: RoleName, method: HttpMethod, url: HttpsUrl): Option<SecretBinding> {
  for (const binding of bindings) {
    if (bindingCovers(binding, role, method, url)) return some(binding);
  }
  return none;
}

/**
 * Whether the caller may have put the value of `secret` in this request
 * itself (E6). A caller is never given a secret, so the answer is no, with
 * one exception: the token of a credential that is handed out (24.3). That
 * token may go where the credential's bindings take it for a role it is
 * handed out to, and in the requests that carry that role's conversation, to
 * its model, since the conversation holds it once it was handed out. A
 * decision is asked as the decision service's own role (DM3), about the state
 * of an agent of another role, which holds the token when that agent was
 * handed it: a decision request may carry a token that is handed out at all.
 * Only the session makes one, to the one endpoint its service has.
 */
export function mayCarry(parameters: EgressParameters, request: EgressRequest, secret: SecretId): boolean {
  const credential = parameters.credentials.find((candidate) => candidate.id === secret);
  if (credential === undefined || credential.handOut.kind === 'Never') return false;
  if (request.caller.kind === 'Decision') return true;
  if (!credential.handOut.roles.includes(request.role)) return false;
  if (request.caller.kind === 'Model') return true;
  return parameters.bindings.some((binding) => binding.secret === secret && bindingCovers(binding, request.role, request.method, request.url));
}

/** The header an attachment writes the secret in. */
export function attachmentHeader(attachment: SecretAttachment): string {
  return attachment.kind === 'Basic' ? 'Authorization' : attachment.header;
}

/** Every header an attachment writes: the secret's, and the fixed ones sent with it. */
export function attachedHeaderNames(attachment: SecretAttachment): readonly string[] {
  return attachment.kind === 'HeaderAndFixed' ? [attachment.header, ...attachment.fixed.map((header) => header.name)] : [attachmentHeader(attachment)];
}

/**
 * True when `value` can be attached by every binding of its secret. A line
 * break or a NUL never can: a value read from a file, or from a `.env` file
 * with CRLF line ends, often ends with one, and it is refused rather than
 * trimmed, since nothing here guesses what the owner meant. A character above
 * 0xFF cannot be a header value as it is; inside `Basic` it is UTF-8 in base64.
 */
export function isAttachableSecret(bindings: readonly SecretBinding[], secret: SecretId, value: string): boolean {
  if (/[\0\r\n]/.test(value)) return false;
  return bindings.every((binding) => binding.secret !== secret || binding.attach.kind === 'Basic' || isHeaderValue(value));
}

/**
 * The headers a caller may not send with a secret: a range asks for part of
 * a response, and a secret a service echoes, cut into parts, is one the
 * redactor cannot recognise (E7).
 */
const RANGE_HEADERS: readonly string[] = ['Range', 'If-Range'];

/**
 * Puts the secret where the binding says, replacing every header of the same
 * name the caller supplied, whatever its case. A range the caller asked for is
 * dropped, so the whole response comes back to be redacted.
 */
export function attachSecret(
  headers: readonly HttpHeader[],
  attachment: SecretAttachment,
  secretValue: string,
): readonly HttpHeader[] {
  const name = attachmentHeader(attachment);
  const value =
    attachment.kind === 'Basic'
      ? `Basic ${toBase64(utf8Encode(`${attachment.username}:${secretValue}`))}`
      : `${attachment.prefix}${secretValue}`;
  const fixed = attachment.kind === 'HeaderAndFixed' ? attachment.fixed.map((header) => ({ name: header.name, value: header.value })) : [];
  return [...withoutHeaders(headers, [...attachedHeaderNames(attachment), ...RANGE_HEADERS]), { name, value }, ...fixed];
}

export function findSecretInRequestWith(patterns: SecretPatterns, request: EgressRequest): Option<SecretId> {
  if (patterns.longest === 0) return none;
  const inUrl = findSecretInText(patterns, formatHttpsUrl(request.url));
  if (inUrl.kind === 'Some') return inUrl;
  for (const header of request.headers) {
    const inName = findSecretInText(patterns, header.name);
    if (inName.kind === 'Some') return inName;
    const inValue = findSecretInText(patterns, header.value);
    if (inValue.kind === 'Some') return inValue;
  }
  if (request.body.kind === 'NoBody') return none;
  return findSecretInBytes(patterns, request.body.payload.bytes);
}

/**
 * The first of `secrets` whose value appears in the request's URL, in a header
 * or in the body: as it is, percent-encoded, in hexadecimal, or inside base64
 * or base64url text (E6).
 */
export function findSecretInRequest(request: EgressRequest, secrets: readonly SecretValue[]): Option<SecretId> {
  return findSecretInRequestWith(compileSecretPatterns(secrets), request);
}
