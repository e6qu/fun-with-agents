// What a model adapter makes of an error its vendor's SDK threw. Both SDKs
// wrap what the egress proxy's fetch rejected with in an error of their own
// ("Connection error.") and keep the real one as its cause, so the causes are
// read too. The proxy's errors are known by name: the adapters do not depend
// on the proxy, and a browser's agent may hold another copy of its classes.

import type { ModelFailure } from './model.ts';

/** How far along the causes to look. The SDKs wrap once or twice. */
const CAUSE_DEPTH = 5;

/** The error and its causes, outermost first. */
function causes(cause: unknown): Error[] {
  const chain: Error[] = [];
  let current: unknown = cause;
  while (chain.length < CAUSE_DEPTH && current instanceof Error) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

/**
 * The failure of a model call whose SDK threw `cause`. `status` is the HTTP
 * status the vendor answered with, when the SDK says there was one.
 *
 * - A denial by the egress proxy is a decision: 403, never repeated.
 * - A request the proxy allowed and could not complete is transient (status 0),
 *   and its detail is the proxy's, which says why.
 * - Anything else without a status is transient, with every message along its
 *   causes, so that the reason is not lost under the SDK's own.
 */
export function providerFailureOf(cause: unknown, status: number | undefined): ModelFailure {
  const chain = causes(cause);
  const denied = chain.find((error) => error.name === 'EgressDeniedError');
  if (denied !== undefined) return { kind: 'ProviderError', status: 403, detail: denied.message, retried: 0 };
  const failed = chain.find((error) => error.name === 'EgressTransportError');
  if (failed !== undefined) return { kind: 'ProviderError', status: 0, detail: failed.message, retried: 0 };
  if (status !== undefined) return { kind: 'ProviderError', status, detail: chain[0]?.message ?? 'the request failed', retried: 0 };
  const detail = chain.length === 0 ? 'the request failed' : chain.map((error) => error.message).join(': ');
  return { kind: 'ProviderError', status: 0, detail, retried: 0 };
}
