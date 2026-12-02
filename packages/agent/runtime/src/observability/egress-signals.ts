// The signals of one egress request (design 31, OB3), the same wherever the
// proxy runs: in the session's process, in a relay, in a Cloudflare egress
// worker. A Client span named for the method, the requests counted by
// outcome and the denials by kind, and a warning for each denial.

import { none, parseTraceparent } from '@fwa/core';
import type { EgressRecord, Option, SignalAttribute, SpanStatus } from '@fwa/core';
import type { RelayObserver } from '@fwa/egress';
import type { Observer } from './observer.ts';

/** Writes one request's signals from `view`, inside the span it is in; the request began at `startMs`. */
export function egressSignals(view: Observer, record: EgressRecord, startMs: number): void {
  const outcome = record.disposition.kind;
  const attributes: SignalAttribute[] = [
    ['http.request.method', record.method],
    ['server.address', record.host],
    ['url.path', record.path],
    ['fwa.role', record.role],
    ['fwa.egress.caller', record.caller.kind],
    ['fwa.egress.rule', record.rule.kind === 'Matched' ? record.rule.id : '(none)'],
    ['fwa.outcome', outcome],
    ['http.request.body.size', record.requestBytes],
    ['http.response.body.size', record.responseBytes],
    ['fwa.egress.redactions', record.redactions],
  ];
  if (record.disposition.kind === 'Sent') attributes.push(['http.response.status_code', record.disposition.status]);
  if (record.secret.kind === 'Attached') attributes.push(['fwa.egress.secret', record.secret.id]);
  const status: SpanStatus =
    record.disposition.kind === 'Sent'
      ? record.disposition.status >= 400
        ? { kind: 'Error', message: `HTTP ${record.disposition.status}` }
        : { kind: 'Unset' }
      : record.disposition.kind === 'Denied'
        ? { kind: 'Error', message: `denied: ${record.disposition.denial.kind}` }
        : { kind: 'Error', message: record.disposition.detail };
  view.span(record.method, 'Client', startMs, status, attributes);
  view.count('fwa.egress.requests', '{request}', 1, [['server.address', record.host], ['fwa.outcome', outcome]]);
  if (record.disposition.kind === 'Denied') {
    view.count('fwa.egress.denials', '{request}', 1, [['server.address', record.host], ['fwa.denial', record.disposition.denial.kind]]);
    view.warn(`egress denied: ${record.method} ${record.host}${record.path}: ${record.disposition.denial.kind}`);
  }
}

/**
 * What a relay (a Node one, or a Cloudflare egress worker) records: each hop
 * in the trace its caller's `traceparent` names, so a browser session's turn
 * and the relay's hops are one trace; and each call refused before it was
 * read, as a warning and a denial.
 */
export function relayObserver(log: Observer): RelayObserver {
  // A malformed header from a caller is no reason to refuse its call: the hop starts a trace of its own.
  const inside = (traceparent: Option<string>): Observer => log.within(traceparent.kind === 'Some' ? parseTraceparent(traceparent.value) : none);
  return {
    now: log.now,
    refused: (status, why, traceparent) => {
      const view = inside(traceparent);
      view.count('fwa.egress.denials', '{request}', 1, [['fwa.denial', `relay ${status}`]]);
      view.warn(`the relay refused a call (${status}): ${why}`);
    },
    record: (record, traceparent, startMs) => egressSignals(inside(traceparent), record, startMs),
  };
}
