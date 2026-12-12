// `fwa egress serve` (29.4, I5): the egress proxy in front of another agent's
// model calls. The other agent is pointed at this address as if it were the
// vendor (`ANTHROPIC_BASE_URL`, a `baseUrl` in its model list); each call is
// sent on through the proxy, under one role's rules, hooks and budgets, with
// that role's key attached, and its answer comes back redacted, streamed as it
// arrives. The key never reaches the other agent.
//
// It is written against the standard Request and Response; a host with an
// HTTP server serves it, on a loopback address. What it checks, in order:
//
//   - the path and the method: one of the two routes, a POST;
//   - no `Origin` header: its callers are programs on this machine, and a web
//     page has no business here;
//   - the token: the other agent presents it where it would present its API
//     key (`x-api-key`, or `Authorization: Bearer`), and it is compared by
//     digest in constant time. It opens no upstream by itself;
//   - how many calls are open at once, and the size of the call;
//   - the body: a JSON object naming a model whose price the configuration
//     knows, with an output limit, so that what the call may cost is bounded.
//     A call that sets none is refused, or given the limit the configuration
//     names for the role and route (`decideOutputLimit`), which is then
//     written into the body that is sent;
//   - the hooks, then the proxy's own rules, bindings, scanning and budgets.
//
// Every call is also told to `EdgeObserver` (31): a refusal before the call
// is read, and for a call that is read, each hop's record and what it cost. A
// caller's `traceparent` header puts them in its trace.
//
// What it does not do is contain the other agent. Its own tools (a shell, a
// file editor, a fetch) run with whatever access that agent has; this protects
// the keys and the budgets, nothing more.

import { APPLICATION_JSON, none, some } from '@fwa/core';
import type { EffectId, EgressCaller, EgressDenial, EgressRecord, HttpHeader, MicroUsd, ModelPricing, Option, RoleName } from '@fwa/core';
import { decideOutputLimit, describeDenial, EDGE_TARGETS, parseHttpsUrl } from '../pure/index.ts';
import type { GivenOutputLimit, OutputLimitDecision, RoleOutputLimits } from '../pure/index.ts';
import { refusedByHook } from '../proxy/gated.ts';
import type { EgressGate } from '../proxy/gated.ts';
import type { EgressStream, StreamingEgressProxy } from '../proxy/proxy.ts';
import { MIN_RELAY_TOKEN_LENGTH } from '../relay/relay-server.ts';
import { NO_SPEND, UsageMeter, edgeSpend, edgeSpendBound } from './edge-usage.ts';
import type { EdgeProvider, EdgeTokens } from './edge-usage.ts';

interface EdgeRoute {
  readonly provider: EdgeProvider;
  /** Where the vendor answers this route. */
  readonly upstream: string;
  /** The request field that limits the output, which the vendor's API names. */
  readonly outputLimit: 'max_tokens' | 'max_output_tokens';
}

function routeOf(provider: EdgeProvider): EdgeRoute {
  const target = EDGE_TARGETS[provider];
  return { provider, upstream: `https://${target.host}${target.path}`, outputLimit: target.outputField };
}

/** The two routes, by path. A client's base URL is this server's address with `/anthropic` or `/openai`. */
export const EDGE_ROUTES: { readonly [path: string]: EdgeRoute } = {
  '/anthropic/v1/messages': routeOf('anthropic'),
  '/openai/v1/responses': routeOf('openai'),
};

/** A call's output limit: its own, or the one the proxy wrote into its body. */
export type EdgeOutputLimit = Exclude<OutputLimitDecision, { readonly kind: 'Refuse' }>;

/**
 * The request headers a call keeps: what the two APIs read to understand the
 * call. Anything else the client sends, its credentials first, is dropped; the
 * proxy attaches the role's key by its binding.
 */
const KEPT_HEADERS = ['accept', 'anthropic-beta', 'anthropic-version', 'content-type', 'idempotency-key', 'openai-beta', 'user-agent'];

/** How a call's spend was learned, for the ledger. */
export type EdgeSpendSource =
  | { readonly kind: 'Reported'; readonly tokens: EdgeTokens }
  /** The bound in `edge-usage.ts`: the counts could not be read. */
  | { readonly kind: 'Bounded'; readonly why: string }
  /** The vendor answered with an error status: nothing is billed for it. */
  | { readonly kind: 'NotBilled'; readonly status: number };

/**
 * Where the host keeps what each call did, durably, so that a proxy started
 * again continues against the budgets already used. Each is told before the
 * next step of the call is taken.
 */
export interface EdgeLedger {
  /** A call about to be decided, with the most it can cost, and whether the proxy gave it its output limit. */
  readonly call: (call: EffectId, model: string, bound: MicroUsd, limit: EdgeOutputLimit) => void;
  /** A hop about to reach the vendor: the record it has if nothing more is heard of it. */
  readonly sending: (call: EffectId, record: EgressRecord) => void;
  /** A hop's record, once its end is known. */
  readonly record: (call: EffectId, record: EgressRecord) => void;
  /** What the call cost, once it has ended. */
  readonly spent: (call: EffectId, amount: MicroUsd, source: EdgeSpendSource) => void;
}

/**
 * Where the host's signals for the calls come from (31). `traceparent` is the
 * caller's header as it was given, unparsed.
 */
export interface EdgeObserver {
  /** The host's clock, which times each hop for its span. */
  readonly now: () => number;
  /** A call refused before it was decided: the status it was answered with, and why. */
  readonly refused: (status: number, why: string, traceparent: Option<string>) => void;
  /** A call about to be decided: what follows of it is told to what this returns. */
  readonly call: (call: EffectId, provider: EdgeProvider, model: string, traceparent: Option<string>, limit: EdgeOutputLimit) => EdgeCallObserver;
}

export interface EdgeCallObserver {
  /** A hop is done; it began at `startMs`, by the observer's clock. */
  readonly record: (record: EgressRecord, startMs: number) => void;
  /** The call has ended, at this cost. Told once. */
  readonly spent: (amount: MicroUsd, source: EdgeSpendSource) => void;
}

/** Every option is required; nothing has a default (principle 3). */
export interface EdgeOptions {
  /** The proxy, made with the usage the ledger already holds. */
  readonly proxy: StreamingEgressProxy;
  /** The role whose rules, bindings, hooks and budgets every call is under. */
  readonly role: RoleName;
  /** The deployment's egress hooks, asked before each call is decided. */
  readonly gate: EgressGate;
  /** What to do, on each route, with a call of the role's that sets no output limit. */
  readonly outputLimits: RoleOutputLimits;
  /** The price of a model, by vendor and name, from the configuration. None for a model it does not name. */
  readonly prices: (provider: EdgeProvider, model: string) => Option<ModelPricing>;
  readonly ledger: EdgeLedger;
  /** A new id for each call, unique in the ledger. */
  readonly nextCall: () => EffectId;
  /** Why calls are refused, once something has stopped the proxy. */
  readonly stopped: () => Option<string>;
  readonly token: string;
  /** The largest call read, in bytes. */
  readonly maxRequestBytes: number;
  /** How many calls may be open at once. */
  readonly maxConcurrent: number;
  readonly observe: EdgeObserver;
}

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** Compares without stopping at the first difference. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}

async function bodyBytes(request: Request, limit: number): Promise<Uint8Array | undefined> {
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > limit) {
        // Not waited for: the caller may never finish sending, and the refusal does not depend on it.
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      parts.push(chunk.value);
    }
  } catch {
    return undefined;
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

/** The token as the client presents its API key: Anthropic's SDK in `x-api-key`, OpenAI's as a bearer token. */
function presentedToken(headers: Headers): string | undefined {
  const key = headers.get('x-api-key');
  if (key !== null) return key;
  const authorization = headers.get('authorization');
  return authorization !== null && authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined;
}

type ErrorKind = 'Authentication' | 'Permission' | 'Invalid' | 'NotFound' | 'TooLarge' | 'Busy' | 'Upstream';

const STATUS: { readonly [kind in ErrorKind]: number } = { Authentication: 401, Permission: 403, Invalid: 400, NotFound: 404, TooLarge: 413, Busy: 429, Upstream: 502 };

const ANTHROPIC_TYPE: { readonly [kind in ErrorKind]: string } = {
  Authentication: 'authentication_error',
  Permission: 'permission_error',
  Invalid: 'invalid_request_error',
  NotFound: 'not_found_error',
  TooLarge: 'request_too_large',
  Busy: 'rate_limit_error',
  Upstream: 'api_error',
};

/** An error in the shape the client's SDK reads, so the reason reaches the other agent's user. */
function failure(provider: EdgeProvider | undefined, kind: ErrorKind, message: string): Response {
  const text = `fwa egress serve: ${message}`;
  const body =
    provider === 'openai'
      ? { error: { message: text, type: ANTHROPIC_TYPE[kind], param: null, code: null } }
      : { type: 'error', error: { type: ANTHROPIC_TYPE[kind], message: text } };
  return new Response(`${JSON.stringify(body)}\n`, { status: STATUS[kind], headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

function isBag(input: unknown): input is { readonly [key: string]: unknown } {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

/**
 * The body with `"field": tokens` as its first member. The body is a JSON
 * object that does not have the field, so only white space (or a byte order
 * mark) comes before its opening brace, and it has at least its model after
 * it. The rest of the body is sent as the client wrote it.
 */
function withOutputLimit(bytes: Uint8Array, field: string, tokens: number): Uint8Array {
  const brace = bytes.indexOf(0x7b);
  const member = new TextEncoder().encode(`${JSON.stringify(field)}:${tokens},`);
  const out = new Uint8Array(bytes.length + member.length);
  out.set(bytes.subarray(0, brace + 1), 0);
  out.set(member, brace + 1);
  out.set(bytes.subarray(brace + 1), brace + 1 + member.length);
  return out;
}

/** What the body says that matters here: the model, and the most it may write; with the body to send, which may have been given its limit. */
function callOf(
  route: EdgeRoute,
  bytes: Uint8Array,
  limits: RoleOutputLimits,
): { readonly ok: true; readonly model: string; readonly limit: EdgeOutputLimit; readonly bytes: Uint8Array } | { readonly ok: false; readonly reason: string } {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, reason: 'the body is not JSON in UTF-8' };
  }
  if (!isBag(body)) return { ok: false, reason: 'the body is not a JSON object' };
  const model = body['model'];
  if (typeof model !== 'string' || model === '') return { ok: false, reason: '"model" must name a model' };
  const value = body[route.outputLimit];
  const given: GivenOutputLimit = !(route.outputLimit in body) ? { kind: 'Absent' } : typeof value === 'number' && Number.isSafeInteger(value) ? { kind: 'Count', tokens: value } : { kind: 'Malformed' };
  const decided = decideOutputLimit(limits, route.provider, given);
  switch (decided.kind) {
    case 'Refuse':
      return { ok: false, reason: decided.reason };
    case 'Given':
      return { ok: true, model, limit: decided, bytes };
    case 'Insert':
      return { ok: true, model, limit: decided, bytes: withOutputLimit(bytes, decided.field, decided.tokens) };
  }
}

export async function edgeHandler(options: EdgeOptions): Promise<(request: Request) => Promise<Response>> {
  if (options.token.length < MIN_RELAY_TOKEN_LENGTH) throw new Error(`the token must be at least ${MIN_RELAY_TOKEN_LENGTH} characters long`);
  if (!Number.isInteger(options.maxRequestBytes) || options.maxRequestBytes < 1) throw new Error('the largest call size must be at least one byte');
  if (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1) throw new Error('there must be room for at least one call at a time');
  const expected = await digest(options.token);
  const { proxy, ledger, role } = options;
  let open = 0;

  return async (request) => {
    const url = new URL(request.url);
    const header = request.headers.get('traceparent');
    const traceparent: Option<string> = header === null ? none : some(header);
    const route = EDGE_ROUTES[url.pathname];
    /** A call refused before it is decided, which the host is told of. */
    const refuse = (kind: ErrorKind, message: string): Response => {
      options.observe.refused(STATUS[kind], message, traceparent);
      return failure(route?.provider, kind, message);
    };
    if (route === undefined) return refuse('NotFound', `there is nothing at ${url.pathname}; the routes are ${Object.keys(EDGE_ROUTES).join(' and ')}`);
    const { provider } = route;
    if (request.method !== 'POST') return refuse('NotFound', 'a call is a POST');
    if (request.headers.has('origin')) return refuse('Permission', 'this proxy serves programs on this machine, not web pages');
    const presented = presentedToken(request.headers);
    if (presented === undefined || !sameBytes(await digest(presented), expected)) return refuse('Authentication', 'the token is missing or wrong (give it where the API key would go)');
    const stopped = options.stopped();
    if (stopped.kind === 'Some') return refuse('Permission', stopped.value);
    if (open >= options.maxConcurrent) return refuse('Busy', 'as many calls are open as this proxy allows');

    open += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      open -= 1;
    };
    try {
      const read = await bodyBytes(request, options.maxRequestBytes);
      if (read === undefined) {
        release();
        return refuse('TooLarge', `a call is at most ${options.maxRequestBytes} bytes`);
      }
      const call = callOf(route, read, options.outputLimits);
      if (!call.ok) {
        release();
        return refuse('Invalid', call.reason);
      }
      const pricing = options.prices(provider, call.model);
      if (pricing.kind === 'None') {
        release();
        return refuse('Invalid', `the configuration names no ${provider} model "${call.model}", so what a call to it costs is not known`);
      }
      const target = parseHttpsUrl(`${route.upstream}${url.search}`);
      if (!target.ok) {
        release();
        return refuse('Invalid', describeDenial(target.error));
      }

      // What is sent, with the limit the proxy gave it if it had none.
      const { bytes } = call;
      const id = options.nextCall();
      const bound = edgeSpendBound(bytes.length, call.limit.tokens, pricing.value);
      ledger.call(id, call.model, bound, call.limit);
      const signals = options.observe.call(id, provider, call.model, traceparent, call.limit);
      let hopStart = options.observe.now();
      /** A hop's record, kept in the ledger and told to the host; the next hop's span starts when this one ends. */
      const recorded = (record: EgressRecord): void => {
        ledger.record(id, record);
        signals.record(record, hopStart);
        hopStart = options.observe.now();
      };
      const caller: EgressCaller = { kind: 'Model', effect: id };
      let spent = false;
      const spend = (amount: MicroUsd, source: EdgeSpendSource): void => {
        if (spent) return;
        spent = true;
        proxy.recordSpend(role, amount);
        ledger.spent(id, amount, source);
        signals.spent(amount, source);
      };
      const refused = (denial: EgressDenial): Response => {
        spend(NO_SPEND, { kind: 'NotBilled', status: 0 });
        release();
        return failure(provider, 'Permission', describeDenial(denial));
      };

      const entry = await options.gate({ caller, role, method: 'POST', url: target.value });
      if (entry.kind === 'Refused') {
        const byHook = refusedByHook({ caller, role, method: 'POST', url: target.value }, entry.hook, entry.reason);
        for (const record of byHook.records) recorded(record);
        return refused(byHook.denial);
      }

      const headers: HttpHeader[] = [];
      request.headers.forEach((value, name) => {
        if (KEPT_HEADERS.includes(name.toLowerCase())) headers.push({ name, value });
      });
      let stream: EgressStream;
      try {
        stream = await proxy.open(
          { caller, role, method: 'POST', url: target.value, headers, body: { kind: 'Body', payload: { mediaType: APPLICATION_JSON, bytes } } },
          request.signal,
          recorded,
          (record) => ledger.sending(id, record),
          'Follow',
        );
      } catch (cause) {
        spend(bound, { kind: 'Bounded', why: 'the call failed before its end was known' });
        release();
        throw cause;
      }
      // Refused before the vendor answered anything it bills: by a rule, a budget, a secret in the body, or a redirect.
      if (stream.kind === 'Denied') return refused(stream.denial);
      if (stream.kind === 'TransportFailed') {
        try {
          await entry.after(0);
        } finally {
          // Charged even when the gate fails: what was sent may have been billed.
          spend(bound, { kind: 'Bounded', why: `the transport failed: ${stream.detail}` });
        }
        release();
        return failure(provider, 'Upstream', `the call could not be completed: ${stream.detail}`);
      }
      const opened = stream;
      try {
        await entry.after(opened.status);
      } catch (cause) {
        // The vendor answered and nobody will read it: it is told so, and the call is charged as one whose end is not known.
        await opened.cancel().catch(() => undefined);
        spend(bound, { kind: 'Bounded', why: 'the egress gate failed after the vendor answered' });
        release();
        throw cause;
      }

      if (opened.status === 204 || opened.status === 205 || opened.status === 304) {
        // A status that has no body: there is nothing to read the usage from, and nothing was generated.
        await opened.cancel();
        spend(NO_SPEND, { kind: 'NotBilled', status: opened.status });
        release();
        return new Response(null, { status: opened.status });
      }
      const billed = opened.status >= 200 && opened.status < 300;
      const contentType = opened.headers.find((header) => header.name.toLowerCase() === 'content-type')?.value ?? '';
      const meter = new UsageMeter(provider, contentType.toLowerCase().startsWith('text/event-stream'));
      /** Ends the call's accounting, once: what the body said, or the bound when it said nothing usable. */
      const settle = (why: Option<string>): void => {
        release();
        if (!billed) return spend(NO_SPEND, { kind: 'NotBilled', status: opened.status });
        const tokens = meter.end();
        if (why.kind === 'None' && tokens.kind === 'Some') return spend(edgeSpend(tokens.value, pricing.value), { kind: 'Reported', tokens: tokens.value });
        spend(bound, { kind: 'Bounded', why: why.kind === 'Some' ? why.value : 'the response did not say what it used' });
      };
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const event = await opened.read();
            switch (event.kind) {
              case 'Chunk':
                meter.push(event.bytes);
                controller.enqueue(event.bytes);
                return;
              case 'End':
                settle(none);
                controller.close();
                return;
              case 'Refused':
                settle(some(describeDenial(event.denial)));
                controller.error(new Error(describeDenial(event.denial)));
                return;
              case 'Failed':
                settle(some(`the response failed: ${event.detail}`));
                controller.error(new Error(event.detail));
                return;
            }
          } catch (cause) {
            settle(some('the response could not be read'));
            controller.error(cause);
          }
        },
        async cancel() {
          // The client went away: the vendor is told, and the call is charged as one whose end is not known.
          settle(some('the client stopped reading the response'));
          await opened.cancel().catch(() => undefined);
        },
      });
      const responseHeaders = new Headers();
      for (const header of opened.headers) responseHeaders.append(header.name, header.value);
      return new Response(body, { status: opened.status, headers: responseHeaders });
    } catch (cause) {
      release();
      throw cause;
    }
  };
}
