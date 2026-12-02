// The egress redaction for signals (design 31, OB5): every log, span and
// metric passes it before a host writes it anywhere. It is built here, where
// secrets are held, so their values stay inside this package (E4); a host is
// given only the function.

import type { SecretId } from '@fwa/core';
import { compileSecretPatterns, redactTextWith } from '../pure/index.ts';
import type { SecretValue } from '../pure/index.ts';
import type { Secrets } from './secrets.ts';

/**
 * Replaces every value of these secrets in a text with its marker. The values
 * are read once, now. A secret that cannot be read now has no value in this
 * process to leak, and is passed over; the proxy, which reads values at each
 * request, refuses to send one it cannot read.
 */
export async function signalRedactor(ids: readonly SecretId[], secrets: Secrets): Promise<(text: string) => string> {
  const values: SecretValue[] = [];
  for (const id of new Set(ids)) {
    const read = await secrets.read(id);
    if (read.ok && read.value !== '') values.push({ id, value: read.value });
  }
  const patterns = compileSecretPatterns(values);
  return (text) => redactTextWith(patterns, text).text;
}
