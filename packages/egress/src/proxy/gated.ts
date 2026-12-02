// The egress hooks in the path of the requests one effect makes (26.3). The
// proxy decides by its rules; before it is asked, the gate asks the
// deployment's hooks, and once the request's status is known it tells them.
// Which hooks run, how, and how their verdicts are recorded is the session's;
// this only puts the gate where every request of the effect passes it.

import { HTTP_METHODS } from '@fwa/core';
import type { EgressCaller, EgressDenial, EgressRecord, HookName, HttpMethod, HttpsUrl, NonEmptyArray, RoleName } from '@fwa/core';
import { parseHttpsUrl } from '../pure/index.ts';
import { EgressDeniedError, EgressTransportError } from './proxy.ts';
import type { EgressProxy } from './proxy.ts';

/** What the hooks are told about a request before it is sent. */
export interface GatedRequest {
  readonly caller: EgressCaller;
  readonly role: RoleName;
  readonly method: HttpMethod;
  readonly url: HttpsUrl;
}

export type GateEntry =
  /** A hook refused the request. Nothing is sent. */
  | { readonly kind: 'Refused'; readonly hook: HookName; readonly reason: string }
  /** The request may go; `after` is given its status once it is known, or 0 when the transport failed. */
  | { readonly kind: 'Passed'; readonly after: (status: number) => Promise<void> };

/** Asked before each logical request. A redirect is the proxy's, under its rules, and is not asked about again. */
export type EgressGate = (request: GatedRequest) => Promise<GateEntry>;

/** The record of a request a hook refused (24.5): not sent, matched against no rule. */
export function refusedByHook(request: GatedRequest, hook: HookName, reason: string): { readonly denial: EgressDenial; readonly records: NonEmptyArray<EgressRecord> } {
  const denial: EgressDenial = { kind: 'HookDenied', hook, reason, method: request.method, host: request.url.host, path: request.url.path };
  const record: EgressRecord = {
    caller: request.caller,
    role: request.role,
    rule: { kind: 'NoRule' },
    method: request.method,
    host: request.url.host,
    path: request.url.path,
    disposition: { kind: 'Denied', denial },
    requestBytes: 0,
    responseBytes: 0,
    secret: { kind: 'NoSecret' },
    redactions: 0,
  };
  return { denial, records: [record] };
}

/** The proxy's two forms for callers, with `gate` asked about every request they make. */
export function gatedEgress(inner: Pick<EgressProxy, 'request' | 'fetchFor'>, gate: EgressGate): Pick<EgressProxy, 'request' | 'fetchFor'> {
  const request: EgressProxy['request'] = async (sent, signal) => {
    const entry = await gate({ caller: sent.caller, role: sent.role, method: sent.method, url: sent.url });
    if (entry.kind === 'Refused') return { kind: 'Denied', ...refusedByHook(sent, entry.hook, entry.reason) };
    const outcome = await inner.request(sent, signal);
    // A request the proxy refused has no `AfterEgress`, as for `web_fetch` (26.3), even when a hop of it was sent
    // before the refusal (a redirect off the rules, a body over the limit): its records say what went out.
    // Nor has an aborted one, whose fetch rejects with the abort's reason: nobody waits for it any more.
    if (outcome.kind === 'Responded') await entry.after(outcome.response.status);
    else if (outcome.kind === 'TransportFailed' && !signal.aborted) await entry.after(0);
    return outcome;
  };

  const fetchFor: EgressProxy['fetchFor'] = (role, caller, onRecord) => {
    const proxied = inner.fetchFor(role, caller, onRecord);
    return async (input, init) => {
      const methodText = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const method = HTTP_METHODS.find((candidate) => candidate === methodText);
      const url = parseHttpsUrl(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      // The proxy refuses and records a request it cannot route; nothing is sent, so there is nothing to judge.
      if (method === undefined || !url.ok) return proxied(input, init);
      const entry = await gate({ caller, role, method, url: url.value });
      if (entry.kind === 'Refused') {
        const refused = refusedByHook({ caller, role, method, url: url.value }, entry.hook, entry.reason);
        for (const record of refused.records) onRecord(record);
        throw new EgressDeniedError(refused.denial);
      }
      let response: Response;
      try {
        response = await proxied(input, init);
      } catch (cause) {
        if (cause instanceof EgressTransportError) await entry.after(0);
        throw cause;
      }
      // A streamed body that later goes over the limit is refused after this: its status was handed on first.
      await entry.after(response.status);
      return response;
    };
  };

  return { request, fetchFor };
}
