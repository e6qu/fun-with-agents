// The agent component's egress proxy, as it is made over the way out it is
// given: wasi:http in the shipped component (`agent.ts`), a stand-in for the
// network in the Egress conformance suite (`test-wasmtime/guest/conformance.ts`).
// One module, so the suite runs the proxy the component runs.

import { createCredentialMint, keepNowhere, createEgressProxy, fetchTransport } from '@fwa/egress';
import type { EgressUsageSnapshot, HandedOutToken, Secrets, StreamingEgressProxy } from '@fwa/egress';
import type { EgressParameters } from '@fwa/core';

export interface GuestEgressOptions {
  readonly parameters: EgressParameters;
  readonly secrets: Secrets;
  readonly initialUsage: EgressUsageSnapshot;
  readonly handedOut: readonly HandedOutToken[];
}

/**
 * Makes egress proxies over `network`, all sharing one credential mint, as a
 * host keeps one (E4.2). `now` is milliseconds since the epoch.
 */
export function guestEgress(network: typeof fetch, now: () => number): (options: GuestEgressOptions) => StreamingEgressProxy {
  const transport = fetchTransport(network);
  const mint = createCredentialMint({ transport, now, keep: keepNowhere });
  return (options) => createEgressProxy({ ...options, transport, mint });
}
