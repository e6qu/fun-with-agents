// What a browser's agent and its relay say to each other (design 24.4). The
// relay is the egress proxy for a browser that holds no secret: the agent
// sends each outbound request to it, and the relay decides by its own rules,
// attaches the secret, sends the request and returns the redacted response.
//
// One call is one logical request, or one request for a credential's token
// to hand out (24.3):
//
//   POST /relay/v1/egress        Authorization: Bearer <relay token>
//   body: a RelayCall as JSON
//   response: RelayFrames, one JSON object per line, in order:
//     Hop*  Sending  Head  Chunk*  Record  End      a response
//     Hop+  Refused | Failed                        no response, or one cut short
//     Hop*  Token | Withheld                        a token handed out, or not
//   where a Hop is `Record` (refused before it was sent, or the record of the
//   proxy's own request for a token) or `Sending Record`.
//
// `Sending` comes just before a hop goes upstream, with the record that hop
// has if nothing more is heard of it; its `Record` follows once it has ended.
// `Head` and every `Chunk` carry the hop's response bytes so far. A hop whose
// `Record` never reaches the agent, because the agent abandoned the body or
// the connection to the relay ended, was still sent: the agent records it
// from these, so that it is logged and counted against the budgets (E8, E9).
//
// A call may carry a W3C `traceparent` header: the span of the agent's that
// made the request, which the relay's own signals are written inside (31).
//
// A call carries no rule, binding, budget or secret: those are the relay's own
// configuration. It carries what the session has used so far, which only the
// agent's event log knows (E9), and the tokens handed out to the session's
// agents that have not expired, each with the seal of the proxy that handed it
// out (E4.2): a relay started since then looks for them once their seals hold,
// and the seal keeps the agent from naming other text as one. The relay keeps
// nothing between calls but the tokens its mint holds (24.3), which it renews
// as it needs to.

import { bytes, fields, integer, list, oneOf, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { EgressDenial, EgressRecord, EgressRequest, EgressUsage, HttpHeader } from '@fwa/core';
import type { EgressUsageSnapshot, HandOutRequest, RedirectMode } from '../proxy/proxy.ts';
import type { HandedOutToken } from '../proxy/mint.ts';

/** What a call asks the relay for. `redirects` is what a redirect does to the request (`RedirectMode`). */
export type RelayAsk =
  | { readonly kind: 'Egress'; readonly request: EgressRequest; readonly redirects: RedirectMode }
  | { readonly kind: 'HandOut'; readonly request: HandOutRequest };

/**
 * Raised when a call or a frame changes shape, or what a caller sends does.
 *
 *   2  records of hops sent (`Sending`), and the bytes received so far
 *   3  a call may carry a `traceparent` header, which the relay allows
 *   4  a call asks for a request or for a token (`HandOut`); records of the
 *      proxy's own requests for tokens (`Exchange`); `Token` and `Withheld`
 *   5  `Token` carries its seal, and a call the tokens handed out (`handedOut`)
 *   6  a request says whether a redirect is followed or returned (`redirects`)
 */
export const RELAY_PROTOCOL_VERSION = 6;
export const RELAY_PATH = '/relay/v1/egress';

export interface RelayCall {
  readonly version: number;
  /** What the session has sent and spent before this request, from its event log. */
  readonly usage: EgressUsageSnapshot;
  /** The tokens handed out to the session's agents that have not expired, from its event log and its calls since. */
  readonly handedOut: readonly HandedOutToken[];
  readonly ask: RelayAsk;
}

const usage: Codec<EgressUsage> = fields<EgressUsage>({ requests: integer, bytes: integer, spend: integer });

export const relayUsage: Codec<EgressUsageSnapshot> = fields<EgressUsageSnapshot>({
  session: usage,
  perRole: list(fields<EgressUsageSnapshot['perRole'][number]>({ role: wire.roleName, usage })),
});

const handOutRequest: Codec<HandOutRequest> = fields<HandOutRequest>({ caller: wire.egressCaller, role: wire.roleName, credential: wire.secretId });

export const handedOutToken: Codec<HandedOutToken> = fields<HandedOutToken>({ credential: wire.secretId, value: string, expiresAt: integer, seal: string });

export const relayCall: Codec<RelayCall> = fields<RelayCall>({
  version: integer,
  usage: relayUsage,
  handedOut: list(handedOutToken),
  ask: tagged<RelayAsk, 'kind'>('kind', { Egress: { request: wire.egressRequest, redirects: oneOf<RedirectMode>(['Follow', 'Return']) }, HandOut: { request: handOutRequest } }),
});

export type RelayFrame =
  /** One hop was decided, and sent or refused. Every hop has one (E8). */
  | { readonly kind: 'Record'; readonly record: EgressRecord }
  /** A hop is about to be sent upstream; its record if nothing more is heard of it. */
  | { readonly kind: 'Sending'; readonly record: EgressRecord }
  /** `received` is the hop's response bytes so far, as its record counts them. */
  | { readonly kind: 'Head'; readonly status: number; readonly headers: readonly HttpHeader[]; readonly received: number }
  | { readonly kind: 'Chunk'; readonly bytes: Uint8Array; readonly received: number }
  | { readonly kind: 'End' }
  | { readonly kind: 'Refused'; readonly denial: EgressDenial }
  | { readonly kind: 'Failed'; readonly detail: string }
  /** The token asked for; `expiresAt` is when it stops working, in milliseconds since the epoch; `seal` is the relay's (`seal.ts`). */
  | { readonly kind: 'Token'; readonly token: string; readonly expiresAt: number; readonly seal: string }
  | { readonly kind: 'Withheld'; readonly detail: string };

export const relayFrame: Codec<RelayFrame> = tagged<RelayFrame, 'kind'>('kind', {
  Record: { record: wire.egressRecord },
  Sending: { record: wire.egressRecord },
  Head: { status: integer, headers: list(wire.httpHeader), received: integer },
  Chunk: { bytes, received: integer },
  End: {},
  Refused: { denial: wire.egressDenial },
  Failed: { detail: string },
  Token: { token: string, expiresAt: integer, seal: string },
  Withheld: { detail: string },
});
