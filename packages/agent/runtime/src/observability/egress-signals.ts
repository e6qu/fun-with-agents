// The signals of one egress request (design 31, OB3), the same wherever the
// proxy runs: in the session's process, in a relay, in a Cloudflare egress
// worker, in `fwa egress serve`. A Client span named for the method, the
// requests counted by outcome and the denials by kind, and a warning for each
// denial.

import { none, parseTraceparent, some } from '@fwa/core';
import type { EffectId, EgressRecord, Option, SignalAttribute, SpanStatus } from '@fwa/core';
import type { EdgeObserver, EdgeSpendSource, RelayObserver } from '@fwa/egress';
import { DURATION_BOUNDS, TOKEN_BOUNDS, correlation } from './observer.ts';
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

/** What `fwa egress serve` records, and the view inside a call's span while it is open (its hooks are written there). */
export interface EdgeSignals extends EdgeObserver {
  readonly within: (call: EffectId) => Observer;
}

/** How a call through `fwa egress serve` ended, for its span: a vendor's error status, or an end that is not known, is an error. */
function spendStatus(source: EdgeSpendSource): SpanStatus {
  switch (source.kind) {
    case 'Reported':
      return { kind: 'Ok' };
    case 'Bounded':
      return { kind: 'Error', message: source.why };
    case 'NotBilled':
      return source.status === 0 ? { kind: 'Error', message: 'refused' } : source.status >= 400 ? { kind: 'Error', message: `HTTP ${source.status}` } : { kind: 'Ok' };
  }
}

/**
 * What `fwa egress serve` records (29.4, 31): each call a server span named as
 * the GenAI conventions name a model call, in the trace its caller's
 * `traceparent` names, with the call's id as its egress request id; its hops
 * inside it; its tokens and cost when it ends; and each call refused before
 * it was read, as a warning and a denial.
 */
export function edgeObserver(log: Observer): EdgeSignals {
  const inside = (traceparent: Option<string>): Observer => log.within(traceparent.kind === 'Some' ? parseTraceparent(traceparent.value) : none);
  /** Each open call's view inside its span, for what the host does for it. */
  const open = new Map<EffectId, Observer>();
  return {
    now: log.now,
    within: (call) => open.get(call) ?? log.with(correlation({ egressRequest: call })),
    refused: (status, why, traceparent) => {
      const view = inside(traceparent);
      view.count('fwa.egress.denials', '{request}', 1, [['fwa.denial', `edge ${status}`]]);
      view.warn(`egress serve refused a call (${status}): ${why}`);
    },
    call: (call, provider, model, traceparent, limit) => {
      const view = inside(traceparent).with(correlation({ egressRequest: call }));
      const base: readonly SignalAttribute[] = [
        ['gen_ai.operation.name', 'chat'],
        ['gen_ai.system', provider],
        ['gen_ai.request.model', model],
      ];
      // Whether the output limit was the caller's or the proxy's own (29.3).
      const span = view.start(`chat ${model}`, 'Server', [...base, ['gen_ai.request.max_tokens', limit.tokens], ['fwa.egress.output_limit', limit.kind === 'Insert' ? 'Inserted' : 'Given']]);
      if (limit.kind === 'Insert') view.info(`egress serve gave a call that set no output limit ${limit.field} ${limit.tokens}`);
      const within = view.within(some(span.context));
      open.set(call, within);
      return {
        record: (record, startMs) => egressSignals(within, record, startMs),
        spent: (amount, source) => {
          const ended: SignalAttribute[] = [...base, ['fwa.egress.spend', source.kind]];
          within.histogram('gen_ai.server.request.duration', 's', (within.now() - span.startMs) / 1000, DURATION_BOUNDS, ended);
          if (source.kind === 'Reported') {
            within.histogram('gen_ai.client.token.usage', '{token}', source.tokens.input, TOKEN_BOUNDS, [...base, ['gen_ai.token.type', 'input']]);
            within.histogram('gen_ai.client.token.usage', '{token}', source.tokens.output, TOKEN_BOUNDS, [...base, ['gen_ai.token.type', 'output']]);
          }
          within.count('fwa.cost', '{microUSD}', amount, ended);
          span.end(spendStatus(source), [['fwa.egress.spend', source.kind], ['fwa.cost', amount]]);
          open.delete(call);
        },
      };
    },
  };
}
