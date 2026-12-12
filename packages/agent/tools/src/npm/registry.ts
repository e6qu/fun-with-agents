// Talking to an npm registry for `npm_install` (7.6): packuments and tarballs,
// fetched with the egress proxy's fetch for the calling role, so the egress
// rules decide whether the role may reach the registry and every request is
// recorded. Every answer is read with a bound: what is left of the install's
// download budget.

import { EgressDeniedError, EgressTransportError } from '@fwa/egress';
import { concatBytes, err, ok, toBase64 } from '@fwa/core';
import type { Result } from '@fwa/core';
import { readPackument, strongestDigest } from '@fwa/npm';
import type { Known } from '@fwa/npm';

export type RegistryFailure =
  | { readonly kind: 'EgressDenied'; readonly detail: string }
  | { readonly kind: 'TransportFailed'; readonly detail: string }
  | { readonly kind: 'HttpStatus'; readonly status: number; readonly url: string }
  | { readonly kind: 'DownloadLimit'; readonly limit: number }
  | { readonly kind: 'BadPackument'; readonly name: string; readonly detail: string }
  | { readonly kind: 'IntegrityMismatch'; readonly name: string; readonly version: string; readonly integrity: string }
  | { readonly kind: 'UnsupportedIntegrity'; readonly name: string; readonly version: string; readonly integrity: string };

export function describeRegistryFailure(failure: RegistryFailure): string {
  switch (failure.kind) {
    case 'EgressDenied':
      return failure.detail;
    case 'TransportFailed':
      return `the registry could not be reached: ${failure.detail}`;
    case 'HttpStatus':
      return `the registry answered ${failure.status} to ${failure.url}`;
    case 'DownloadLimit':
      return `the install would fetch more than ${failure.limit} bytes, the most one install may fetch (npm.maxDownloadBytes)`;
    case 'BadPackument':
      return `the registry's description of ${failure.name} cannot be read: ${failure.detail}`;
    case 'IntegrityMismatch':
      return `the tarball of ${failure.name}@${failure.version} does not match its integrity ${failure.integrity}`;
    case 'UnsupportedIntegrity':
      return `the integrity of ${failure.name}@${failure.version}, "${failure.integrity.slice(0, 80)}", names no algorithm install can check`;
  }
}

/** What is left of the bytes one install may fetch, shared by its requests. */
export class DownloadBudget {
  private spent = 0;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  get used(): number {
    return this.spent;
  }
  /** False when the bytes would pass the limit; they are counted either way. */
  take(bytes: number): boolean {
    this.spent += bytes;
    return this.spent <= this.limit;
  }
}

export interface RegistryContext {
  readonly fetch: typeof globalThis.fetch;
  readonly signal: AbortSignal;
  /** The registry's address, ending in `/`. */
  readonly registry: string;
  readonly budget: DownloadBudget;
}

type Answer = { readonly kind: 'Bytes'; readonly bytes: Uint8Array } | { readonly kind: 'NotFound' };

async function get(context: RegistryContext, url: string, accept: string): Promise<Result<Answer, RegistryFailure>> {
  try {
    // A redirect is never followed (7.5): it is a failure, as any answer but 200 or 404.
    const response = await context.fetch(url, { method: 'GET', headers: { accept }, signal: context.signal, redirect: 'manual' });
    if (response.status === 404) {
      await response.body?.cancel();
      return ok({ kind: 'NotFound' });
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      return err({ kind: 'HttpStatus', status: response.status, url });
    }
    const parts: Uint8Array[] = [];
    if (response.body !== null) {
      const reader = response.body.getReader();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!context.budget.take(chunk.value.length)) {
          await reader.cancel();
          return err({ kind: 'DownloadLimit', limit: context.budget.limit });
        }
        parts.push(chunk.value);
      }
    }
    return ok({ kind: 'Bytes', bytes: concatBytes(parts) });
  } catch (cause) {
    if (cause instanceof EgressDeniedError) return err({ kind: 'EgressDenied', detail: cause.message });
    if (cause instanceof EgressTransportError) return err({ kind: 'TransportFailed', detail: cause.message });
    throw cause;
  }
}

/** npm's request for the abbreviated packument, which holds what install needs and is far smaller. */
const PACKUMENT_TYPES = 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8';

/**
 * A packument's address: the registry, then the name. npm writes a scope's
 * `/` as `%2f`; the egress proxy refuses an encoded slash, since a rule could
 * not tell it from a real one, and registries answer the plain name as well.
 */
export function packumentUrl(registry: string, name: string): string {
  return `${registry}${name}`;
}

export async function fetchPackument(context: RegistryContext, name: string): Promise<Result<Known, RegistryFailure>> {
  const answer = await get(context, packumentUrl(context.registry, name), PACKUMENT_TYPES);
  if (!answer.ok) return answer;
  if (answer.value.kind === 'NotFound') return ok({ kind: 'Absent' });
  const packument = readPackument(new TextDecoder().decode(answer.value.bytes));
  if (!packument.ok) return err({ kind: 'BadPackument', name, detail: `${packument.error.path}: expected ${packument.error.expected}, found ${packument.error.found}` });
  if (packument.value.name !== name) return err({ kind: 'BadPackument', name, detail: `it describes ${packument.value.name.slice(0, 80)}` });
  return ok({ kind: 'Found', packument: packument.value });
}

const ALGORITHMS = { sha512: 'SHA-512', sha384: 'SHA-384', sha256: 'SHA-256', sha1: 'SHA-1' } as const;

/** A tarball, checked against its integrity before anything else looks at it. */
export async function fetchTarball(context: RegistryContext, tarball: string, name: string, version: string, integrity: string): Promise<Result<Uint8Array, RegistryFailure>> {
  const digest = strongestDigest(integrity);
  if (digest.kind === 'None') return err({ kind: 'UnsupportedIntegrity', name, version, integrity });
  const answer = await get(context, tarball, 'application/octet-stream');
  if (!answer.ok) return answer;
  if (answer.value.kind === 'NotFound') return err({ kind: 'HttpStatus', status: 404, url: tarball });
  const found = new Uint8Array(await crypto.subtle.digest(ALGORITHMS[digest.value.algorithm], new Uint8Array(answer.value.bytes)));
  if (toBase64(found) !== digest.value.digest) return err({ kind: 'IntegrityMismatch', name, version, integrity });
  return ok(answer.value.bytes);
}
