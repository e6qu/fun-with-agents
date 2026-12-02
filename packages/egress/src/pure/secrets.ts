// Secret bindings, attachment and outbound scanning (design 24.3, E5, E6).

import { none, some, toBase64, utf8Encode } from '@fwa/core';
import type {
  EgressRequest,
  HostName,
  HttpHeader,
  Option,
  RoleName,
  SecretAttachment,
  SecretBinding,
  SecretId,
} from '@fwa/core';
import { isHeaderValue, withoutHeaders } from './headers.ts';
import { compileSecretPatterns, findSecretInBytes, findSecretInText } from './patterns.ts';
import type { SecretPatterns, SecretValue } from './patterns.ts';
import { formatHttpsUrl } from './url.ts';

/**
 * The binding whose hosts include `host` and whose roles include `role`: the
 * first in configuration order. `checkEgressParameters` reports configurations
 * in which two bindings cover the same host and role.
 */
export function selectBinding(bindings: readonly SecretBinding[], role: RoleName, host: HostName): Option<SecretBinding> {
  for (const binding of bindings) {
    if (binding.hosts.includes(host) && binding.roles.includes(role)) return some(binding);
  }
  return none;
}

/** True when some binding lets `secret` be sent to `host` on behalf of `role`. */
export function isBoundTo(bindings: readonly SecretBinding[], secret: SecretId, role: RoleName, host: HostName): boolean {
  return bindings.some((binding) => binding.secret === secret && binding.hosts.includes(host) && binding.roles.includes(role));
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
 * Puts the secret where the binding says, replacing every header of the same
 * name the caller supplied, whatever its case.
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
  return [...withoutHeaders(headers, attachedHeaderNames(attachment)), { name, value }, ...fixed];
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
 * or in the body: as it is, percent-encoded, or inside base64 or base64url
 * text. Used for the secrets the request's destination is not bound to (E6).
 */
export function findSecretInRequest(request: EgressRequest, secrets: readonly SecretValue[]): Option<SecretId> {
  return findSecretInRequestWith(compileSecretPatterns(secrets), request);
}
