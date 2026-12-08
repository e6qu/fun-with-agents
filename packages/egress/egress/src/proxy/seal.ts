// The seal of a token handed out (24.3, E4.2): an HMAC-SHA256 of the
// credential, the token and its expiry, keyed with the secret the credential
// is minted from. Only a proxy holding that secret can make one or check one.
// A token comes back to a proxy that did not hand it out, or no longer
// remembers doing so: from a session's log, from the host a relay serves, or
// from another session in the same named sandbox. The proxy holds it as its
// own only when the seal shows a proxy with the same secret handed it out, so
// that none of those can pass a stored secret's value, or any other text, off
// as a token a role may carry.

import { fromBase64, toBase64, utf8Encode } from '@fwa/core';
import type { SecretId } from '@fwa/core';

/** Raised if what is sealed changes. It keeps a seal from being read as one over other text. */
const LABEL = 'fwa hand-out seal 1';

function sealed(credential: SecretId, value: string, expiresAt: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(utf8Encode(`${LABEL}\n${credential}\n${String(expiresAt)}\n${value}`));
}

async function keyOf(input: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new Uint8Array(utf8Encode(input)), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

/** The seal of a token, in base64, keyed with `input`: the value of the secret the credential is minted from. */
export async function sealHandedOut(input: string, credential: SecretId, value: string, expiresAt: number): Promise<string> {
  return toBase64(new Uint8Array(await crypto.subtle.sign('HMAC', await keyOf(input, 'sign'), sealed(credential, value, expiresAt))));
}

/**
 * True when `seal` is the seal of the token under `input`. Compared by the
 * platform, in constant time. A seal that cannot be checked does not hold.
 */
export async function checkHandedOutSeal(input: string, credential: SecretId, value: string, expiresAt: number, seal: string): Promise<boolean> {
  const decoded = fromBase64(seal);
  if (decoded.kind !== 'Bytes') return false;
  try {
    return await crypto.subtle.verify('HMAC', await keyOf(input, 'verify'), new Uint8Array(decoded.bytes), sealed(credential, value, expiresAt));
  } catch {
    return false;
  }
}
