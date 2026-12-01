// What a browser's agent and its relay say to each other (design 24.4). The
// relay is the egress proxy for a browser that holds no secret: the agent
// sends each outbound request to it, and the relay decides by its own rules,
// attaches the secret, sends the request and returns the redacted response.
//
// One call is one logical request:
//
//   POST /relay/v1/egress        Authorization: Bearer <relay token>
//   body: a RelayCall as JSON
//   response: RelayFrames, one JSON object per line, in order:
//     Record*  Head  Chunk*  Record  End        a response
//     Record+  Refused | Failed                 no response, or one cut short
//
// A call carries no rule, binding, budget or secret: those are the relay's own
// configuration. It carries what the session has used so far, which only the
// agent's event log knows (E9); the relay keeps nothing between calls.

import { bytes, fields, integer, list, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { EgressDenial, EgressRecord, EgressRequest, EgressUsage, HttpHeader } from '@fwa/core';
import type { EgressUsageSnapshot } from '../proxy/proxy.ts';

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_PATH = '/relay/v1/egress';

export interface RelayCall {
  readonly version: number;
  /** What the session has sent and spent before this request, from its event log. */
  readonly usage: EgressUsageSnapshot;
  readonly request: EgressRequest;
}

const usage: Codec<EgressUsage> = fields<EgressUsage>({ requests: integer, bytes: integer, spend: integer });

export const relayUsage: Codec<EgressUsageSnapshot> = fields<EgressUsageSnapshot>({
  session: usage,
  perRole: list(fields<EgressUsageSnapshot['perRole'][number]>({ role: wire.roleName, usage })),
});

export const relayCall: Codec<RelayCall> = fields<RelayCall>({ version: integer, usage: relayUsage, request: wire.egressRequest });

export type RelayFrame =
  /** One hop was decided, and sent or refused. Every hop has one (E8). */
  | { readonly kind: 'Record'; readonly record: EgressRecord }
  | { readonly kind: 'Head'; readonly status: number; readonly headers: readonly HttpHeader[] }
  | { readonly kind: 'Chunk'; readonly bytes: Uint8Array }
  | { readonly kind: 'End' }
  | { readonly kind: 'Refused'; readonly denial: EgressDenial }
  | { readonly kind: 'Failed'; readonly detail: string };

export const relayFrame: Codec<RelayFrame> = tagged<RelayFrame, 'kind'>('kind', {
  Record: { record: wire.egressRecord },
  Head: { status: integer, headers: list(wire.httpHeader) },
  Chunk: { bytes },
  End: {},
  Refused: { denial: wire.egressDenial },
  Failed: { detail: string },
});
