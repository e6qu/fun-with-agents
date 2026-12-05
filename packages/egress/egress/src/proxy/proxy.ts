// The egress proxy (design section 24): the imperative shell around the pure
// decisions in `../pure`. It reads secrets, calls the transport, keeps the usage
// counters and decides nothing itself.
//
// `request` and `fetchFor` share one path, `hop`: every request and every
// redirect is decided by `decideHop`, the secret is attached immediately before
// the transport is called, and the response leaves through the redactor.

import { absurd, concatBytes, HTTP_METHODS, isNonEmpty, MediaType, none, OCTET_STREAM, some } from '@fwa/core';
import type {
  EgressCaller,
  EgressDenial,
  EgressDisposition,
  EgressOutcome,
  EgressParameters,
  EgressRecord,
  EgressRequest,
  EgressUsage,
  HttpHeader,
  HttpMethod,
  MicroUsd,
  NonEmptyArray,
  Option,
  RoleName,
  SecretId,
} from '@fwa/core';
import {
  addUsage,
  attachSecret,
  boundSecret,
  checkEgressParameters,
  compileSecretPatterns,
  createRedactorWith,
  decideHop,
  describeDenial,
  describeParameterProblem,
  findSecretInText,
  formatHttpsUrl,
  forwardableHeaders,
  headersSize,
  headerValue,
  isAttachableSecret,
  malformedHeader,
  matchRule,
  parseHttpsUrl,
  recordHop,
  redactTextWith,
  redirectStep,
  requestSize,
  returnableHeaders,
  ZERO_USAGE,
} from '../pure/index.ts';
import type { Hop, SecretPatterns, SecretValue } from '../pure/index.ts';
import type { Secrets } from './secrets.ts';
import type { Transport, TransportResponse } from './transport.ts';

export interface EgressUsageSnapshot {
  readonly session: EgressUsage;
  readonly perRole: readonly { readonly role: RoleName; readonly usage: EgressUsage }[];
}

/** Every option is required; nothing has a default (principle 3). */
export interface EgressProxyOptions {
  readonly parameters: EgressParameters;
  readonly secrets: Secrets;
  readonly transport: Transport;
  /** The counters to continue from: zero for a new session, the logged totals after a recovery. */
  readonly initialUsage: EgressUsageSnapshot;
}

export interface EgressProxy {
  /** One logical request, buffered. Never rejects for a domain failure. */
  readonly request: (request: EgressRequest, signal: AbortSignal) => Promise<EgressOutcome>;
  /**
   * A WHATWG fetch for a vendor SDK (E10). The response body is streamed
   * through the redactor. `onRecord` is called once per hop; for the hop that
   * is answered, when its body ends, fails or is cancelled.
   */
  readonly fetchFor: (role: RoleName, caller: EgressCaller, onRecord: (record: EgressRecord) => void) => typeof fetch;
  readonly usage: () => EgressUsageSnapshot;
  /** Adds a cost learned after the fact, such as a model call's (E9). */
  readonly recordSpend: (role: RoleName, amount: MicroUsd) => void;
  /**
   * A function that replaces every bound secret value in a text with its
   * marker (X6). For text that is about to leave the machine in a request
   * body; the request is still decided by the proxy afterwards, which refuses
   * one that holds a secret. The values are read once, when this is called.
   */
  readonly redactor: () => Promise<(text: string) => { readonly text: string; readonly redactions: number }>;
}

/**
 * The proxy with its streamed form in the open: what a relay serves from
 * (24.4). `onRecord` is called as for `fetchFor`.
 */
export interface StreamingEgressProxy extends EgressProxy {
  readonly open: OpenEgress;
}

/**
 * The body of a request a fetch was asked for. Where the browser does not
 * give a request's body as a stream (Firefox has no `Request.body`), a GET or
 * HEAD has none, and an empty one read from any other method counts as none.
 */
async function bodyOf(prepared: Request, headers: readonly HttpHeader[]): Promise<EgressRequest['body']> {
  const stream: ReadableStream<Uint8Array> | null | undefined = prepared.body;
  if (stream === null) return { kind: 'NoBody' };
  if (stream === undefined && (prepared.method === 'GET' || prepared.method === 'HEAD')) return { kind: 'NoBody' };
  const bytes = new Uint8Array(await prepared.arrayBuffer());
  if (stream === undefined && bytes.length === 0) return { kind: 'NoBody' };
  return { kind: 'Body', payload: { mediaType: mediaTypeOf(headers), bytes } };
}

/** What `fetchFor`'s fetch rejects with, and what its body fails with, when the proxy says no. */
export class EgressDeniedError extends Error {
  readonly denial: EgressDenial;

  constructor(denial: EgressDenial) {
    super(describeDenial(denial));
    this.name = 'EgressDeniedError';
    this.denial = denial;
  }
}

/** What `fetchFor`'s fetch rejects with when the request was allowed and could not be completed. */
export class EgressTransportError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(`egress failed: ${detail}`);
    this.name = 'EgressTransportError';
    this.detail = detail;
  }
}

interface Loaded {
  readonly values: readonly SecretValue[];
  readonly patterns: SecretPatterns;
  /** Why the proxy cannot work: a secret named by a binding could not be read, or cannot be attached as it is. */
  readonly unavailable: Option<SecretId>;
}

/** One step of a response body as the proxy hands it on, already redacted. */
export type EgressBodyEvent =
  | { readonly kind: 'Chunk'; readonly bytes: Uint8Array }
  | { readonly kind: 'End' }
  | { readonly kind: 'Refused'; readonly denial: EgressDenial }
  | { readonly kind: 'Failed'; readonly detail: string };

type Closed =
  | { readonly kind: 'Denied'; readonly denial: EgressDenial }
  | { readonly kind: 'TransportFailed'; readonly detail: string };

/** One logical request, opened: refused, or answered with a body still to be read. */
export type EgressStream =
  | Closed
  | {
      readonly kind: 'Open';
      readonly status: number;
      readonly headers: readonly HttpHeader[];
      /** The next piece of the redacted body. The hop's record is emitted when this stops yielding chunks. */
      readonly read: () => Promise<EgressBodyEvent>;
      /** Abandons the body. The hop is recorded with what had been received. */
      readonly cancel: () => Promise<void>;
      /** The hop's response bytes so far, headers included, as its record will count them. */
      readonly received: () => number;
    };

type BodyState =
  | { readonly kind: 'Reading' }
  /** The upstream has ended and the last output has been handed over; the next read ends the hop. */
  | { readonly kind: 'Draining' }
  | { readonly kind: 'Finished'; readonly disposition: EgressDisposition };

function describeFailure(cause: unknown): string {
  if (!(cause instanceof Error)) return 'the transport failed without an error';
  return cause.cause instanceof Error ? `${cause.message}: ${cause.cause.message}` : cause.message;
}

function closedBy(disposition: EgressDisposition): Closed {
  switch (disposition.kind) {
    case 'Denied':
      return { kind: 'Denied', denial: disposition.denial };
    case 'TransportFailed':
      return { kind: 'TransportFailed', detail: disposition.detail };
    case 'Sent':
      throw new Error('egress: a refused hop was recorded as sent');
    default:
      return absurd(disposition);
  }
}

function recorded(records: readonly EgressRecord[]): NonEmptyArray<EgressRecord> {
  if (isNonEmpty(records)) return records;
  throw new Error('egress: an outcome was reached without a record');
}

function parseMethod(text: string): Option<HttpMethod> {
  const method = HTTP_METHODS.find((candidate) => candidate === text);
  return method === undefined ? none : some(method);
}

function mediaTypeOf(headers: readonly HttpHeader[]): MediaType {
  const declared = headerValue(headers, 'content-type');
  // A message without a usable Content-Type is application/octet-stream (RFC 9110 8.3).
  if (declared.kind === 'None') return OCTET_STREAM;
  const parsed = MediaType.parse(declared.value);
  return parsed.ok ? parsed.value : OCTET_STREAM;
}

/**
 * Opens one logical request: every hop decided, sent or refused, and recorded
 * through `onRecord`. Just before a hop reaches the transport, `onSending` is
 * given the record that hop has if nothing more is heard of it (its end is
 * recorded through `onRecord` as usual). A relay passes that on, so that its
 * client can record a hop whose end it never hears of (E8, E9).
 */
export type OpenEgress = (
  request: EgressRequest,
  signal: AbortSignal,
  onRecord: (record: EgressRecord) => void,
  onSending: (record: EgressRecord) => void,
) => Promise<EgressStream>;

/** For a caller that has every hop's end in hand: a hop that is being sent needs no notice. */
const unnoticed = (): void => undefined;

/**
 * The two forms a caller uses, the buffered request and the fetch for a vendor
 * SDK, over one way of opening a request. The proxy opens through its own
 * rules and transport; a browser without secrets opens through its relay
 * (24.4). `unroutable` records a request that has no destination to decide on.
 */
export function egressOver(open: OpenEgress, unroutable: (hop: Extract<Hop, { readonly kind: 'Unroutable' }>) => Promise<EgressRecord>): Pick<EgressProxy, 'request' | 'fetchFor'> {
  const request = async (first: EgressRequest, signal: AbortSignal): Promise<EgressOutcome> => {
    const records: EgressRecord[] = [];
    const opened = await open(
      first,
      signal,
      (record) => {
        records.push(record);
      },
      unnoticed,
    );
    if (opened.kind === 'Denied') return { kind: 'Denied', denial: opened.denial, records: recorded(records) };
    if (opened.kind === 'TransportFailed') return { kind: 'TransportFailed', detail: opened.detail, records: recorded(records) };
    const parts: Uint8Array[] = [];
    for (;;) {
      const event = await opened.read();
      switch (event.kind) {
        case 'Chunk':
          parts.push(event.bytes);
          break;
        case 'End':
          return {
            kind: 'Responded',
            response: {
              status: opened.status,
              headers: opened.headers,
              body: { mediaType: mediaTypeOf(opened.headers), bytes: concatBytes(parts) },
            },
            records: recorded(records),
          };
        case 'Refused':
          return { kind: 'Denied', denial: event.denial, records: recorded(records) };
        case 'Failed':
          return { kind: 'TransportFailed', detail: event.detail, records: recorded(records) };
        default:
          return absurd(event);
      }
    }
  };

  const fetchFor = (role: RoleName, caller: EgressCaller, onRecord: (record: EgressRecord) => void): typeof fetch => {
    return async (input, init) => {
      const methodText = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const method = parseMethod(methodText);
      // The proxy has no rules for other methods, so there is nothing to decide or record.
      if (method.kind === 'None') throw new TypeError(`egress: the method ${methodText} is not supported`);

      // A string is parsed as it was written, so nothing a URL parser would repair gets through.
      const urlText = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = parseHttpsUrl(urlText);
      if (!url.ok) {
        const record = await unroutable({
          kind: 'Unroutable',
          caller,
          role,
          method: method.value,
          refusal: { kind: 'Denied', denial: url.error },
        });
        onRecord(record);
        const closed = closedBy(record.disposition);
        throw closed.kind === 'Denied' ? new EgressDeniedError(closed.denial) : new EgressTransportError(closed.detail);
      }

      // Throws a TypeError for a request fetch itself would refuse to build.
      const prepared = new Request(input, init);
      const headers: HttpHeader[] = [];
      for (const [name, value] of prepared.headers) headers.push({ name, value });
      const egressRequest: EgressRequest = {
        caller,
        role,
        method: method.value,
        url: url.value,
        headers,
        body: await bodyOf(prepared, headers),
      };
      const { signal } = prepared;
      const failure = (detail: string): unknown => (signal.aborted ? signal.reason : new EgressTransportError(detail));

      const opened = await open(egressRequest, signal, onRecord, unnoticed);
      if (opened.kind === 'Denied') throw new EgressDeniedError(opened.denial);
      if (opened.kind === 'TransportFailed') throw failure(opened.detail);

      const responseHeaders = new Headers();
      for (const header of opened.headers) responseHeaders.append(header.name, header.value);
      if (opened.status === 204 || opened.status === 205 || opened.status === 304) {
        await opened.cancel();
        return new Response(null, { status: opened.status, headers: responseHeaders });
      }
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const event = await opened.read();
          switch (event.kind) {
            case 'Chunk':
              controller.enqueue(event.bytes);
              return;
            case 'End':
              controller.close();
              return;
            case 'Refused':
              controller.error(new EgressDeniedError(event.denial));
              return;
            case 'Failed':
              controller.error(failure(event.detail));
              return;
            default:
              absurd(event);
          }
        },
        async cancel() {
          await opened.cancel();
        },
      });
      return new Response(body, { status: opened.status, headers: responseHeaders });
    };
  };

  return { request, fetchFor };
}

export function createEgressProxy(options: EgressProxyOptions): StreamingEgressProxy {
  const { parameters, secrets, transport } = options;

  const problems = checkEgressParameters(parameters);
  if (problems.length > 0) {
    throw new Error(`egress parameters are not usable: ${problems.map(describeParameterProblem).join('; ')}`);
  }

  let session = options.initialUsage.session;
  const perRole = new Map<RoleName, EgressUsage>();
  for (const entry of options.initialUsage.perRole) {
    if (perRole.has(entry.role)) throw new Error(`egress: initial usage names role ${entry.role} twice`);
    perRole.set(entry.role, entry.usage);
  }
  // A role that has sent nothing has no entry; its usage is zero.
  const roleUsage = (role: RoleName): EgressUsage => perRole.get(role) ?? ZERO_USAGE;
  const charge = (role: RoleName, delta: EgressUsage): void => {
    session = addUsage(session, delta);
    perRole.set(role, addUsage(roleUsage(role), delta));
  };

  const secretIds: SecretId[] = [];
  for (const binding of parameters.bindings) {
    if (!secretIds.includes(binding.secret)) secretIds.push(binding.secret);
  }

  /** Reads every bound secret. Values live only in the returned object, for one logical request. */
  const loadSecrets = async (): Promise<Loaded> => {
    const reads = await Promise.all(secretIds.map(async (id) => ({ id, read: await secrets.read(id) })));
    const values: SecretValue[] = [];
    let unavailable: Option<SecretId> = none;
    for (const { id, read } of reads) {
      if (read.ok && read.value !== '' && isAttachableSecret(parameters.bindings, id, read.value)) {
        values.push({ id, value: read.value });
      } else if (unavailable.kind === 'None') {
        unavailable = some(id);
      }
    }
    return { values, patterns: compileSecretPatterns(values), unavailable };
  };

  const secretValue = (loaded: Loaded, id: SecretId): string => {
    const found = loaded.values.find((secret) => secret.id === id);
    if (found === undefined) throw new Error(`egress: secret ${id} was not loaded`);
    return found.value;
  };

  const hop = async (
    loaded: Loaded,
    request: EgressRequest,
    redirectsFollowed: number,
    signal: AbortSignal,
    emit: (record: EgressRecord) => void,
    sending: (record: EgressRecord) => void,
  ): Promise<EgressStream> => {
    const { patterns } = loaded;
    const refuse = (refused: Hop): Closed => {
      const record = recordHop(patterns, refused);
      emit(record);
      return closedBy(record.disposition);
    };

    if (loaded.unavailable.kind === 'Some') {
      return refuse({
        kind: 'NotSent',
        request,
        rule: matchRule(parameters.rules, request.role, request.method, request.url),
        refusal: { kind: 'Denied', denial: { kind: 'SecretUnavailable', secret: loaded.unavailable.value } },
      });
    }

    // From the decision to the charge there is no `await`: two requests cannot both take the last of a budget.
    const usage = { session, role: roleUsage(request.role) };
    const decision = decideHop(parameters, request, usage, loaded.values, redirectsFollowed);
    if (decision.kind === 'Deny') {
      return refuse({ kind: 'NotSent', request, rule: decision.rule, refusal: { kind: 'Denied', denial: decision.denial } });
    }
    const { rule, binding } = decision;
    const forwardable = forwardableHeaders(request.headers);
    const headers =
      binding.kind === 'Some'
        ? attachSecret(forwardable, binding.value.attach, secretValue(loaded, binding.value.secret))
        : forwardable;
    if (malformedHeader(headers).kind === 'Some') {
      return refuse({
        kind: 'NotSent',
        request,
        rule: some(rule),
        refusal: { kind: 'TransportFailed', detail: 'a request header is not a valid name and one-line value; nothing was sent' },
      });
    }

    const requestBytes = requestSize(request);
    charge(request.role, { requests: 1, bytes: requestBytes, spend: 0 });
    let responseBytes = 0;
    let redactions = 0;
    const sent = (disposition: EgressDisposition): Hop => ({
      kind: 'Sent',
      request,
      rule,
      secret: boundSecret(binding),
      disposition,
      requestBytes,
      responseBytes,
      redactions,
    });
    const received = (bytes: number): void => {
      responseBytes += bytes;
      charge(request.role, { requests: 0, bytes, spend: 0 });
    };

    sending(recordHop(patterns, sent({ kind: 'TransportFailed', detail: 'the hop was sent and its end was not recorded' })));
    let response: TransportResponse;
    try {
      response = await transport({
        url: formatHttpsUrl(request.url),
        method: request.method,
        headers,
        body: request.body.kind === 'Body' ? request.body.payload.bytes : undefined,
        signal,
      });
    } catch (cause) {
      return refuse(sent({ kind: 'TransportFailed', detail: describeFailure(cause) }));
    }
    const { status } = response;
    received(headersSize(response.headers));
    if (!Number.isInteger(status) || status < 200 || status > 599) {
      return refuse(sent({ kind: 'TransportFailed', detail: `the transport returned status ${String(status)}` }));
    }

    const redirect = redirectStep(request, status, response.headers);
    if (redirect.kind !== 'NotRedirect') {
      try {
        await response.body.cancel();
      } catch (cause) {
        return refuse(sent({ kind: 'TransportFailed', detail: describeFailure(cause) }));
      }
      emit(recordHop(patterns, sent({ kind: 'Sent', status })));
      if (redirect.kind === 'Unfollowable') {
        return refuse({
          kind: 'Unroutable',
          caller: request.caller,
          role: request.role,
          method: redirect.method,
          refusal: { kind: 'Denied', denial: redirect.denial },
        });
      }
      return hop(loaded, redirect.request, redirectsFollowed + 1, signal, emit, sending);
    }

    // A header whose name holds a secret is removed whole; a value is redacted in place.
    const responseHeaders: HttpHeader[] = [];
    for (const header of returnableHeaders(response.headers)) {
      if (findSecretInText(patterns, header.name).kind === 'Some') {
        redactions += 1;
        continue;
      }
      const value = redactTextWith(patterns, header.value);
      redactions += value.redactions;
      responseHeaders.push({ name: header.name, value: value.text });
    }

    const reader = response.body.getReader();
    let redactor = createRedactorWith(patterns);
    let bodyBytes = 0;
    let state: BodyState = { kind: 'Reading' };
    /** Ends the hop, once: the first ending is the one recorded. */
    const finish = (disposition: EgressDisposition): EgressDisposition => {
      if (state.kind === 'Finished') return state.disposition;
      const record = recordHop(patterns, sent(disposition));
      state = { kind: 'Finished', disposition: record.disposition };
      emit(record);
      return record.disposition;
    };
    // Asked through a function, because `state` changes while a read is waiting.
    const isFinished = (): boolean => state.kind === 'Finished';
    const ended = (disposition: EgressDisposition): EgressBodyEvent => {
      switch (disposition.kind) {
        case 'Sent':
          return { kind: 'End' };
        case 'Denied':
          return { kind: 'Refused', denial: disposition.denial };
        case 'TransportFailed':
          return { kind: 'Failed', detail: disposition.detail };
        default:
          return absurd(disposition);
      }
    };

    const read = async (): Promise<EgressBodyEvent> => {
      if (state.kind === 'Finished') throw new Error('egress: a response body was read after it ended');
      if (state.kind === 'Draining') return ended(finish({ kind: 'Sent', status }));
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (cause) {
          return ended(finish({ kind: 'TransportFailed', detail: describeFailure(cause) }));
        }
        // The body may have been cancelled while this read was waiting.
        if (isFinished()) return ended(finish({ kind: 'Sent', status }));
        if (chunk.done) {
          const end = redactor.end();
          redactions += end.redactions;
          if (end.output.length > 0) {
            state = { kind: 'Draining' };
            return { kind: 'Chunk', bytes: end.output };
          }
          return ended(finish({ kind: 'Sent', status }));
        }
        bodyBytes += chunk.value.length;
        received(chunk.value.length);
        if (bodyBytes > parameters.maxResponseBytes) {
          const refused = ended(finish({ kind: 'Denied', denial: { kind: 'ResponseTooLarge', limit: parameters.maxResponseBytes } }));
          try {
            await reader.cancel();
          } catch {
            // The response is already refused and recorded as too large; that stands.
          }
          return refused;
        }
        const step = redactor.push(chunk.value);
        redactor = step.next;
        redactions += step.redactions;
        if (step.output.length > 0) return { kind: 'Chunk', bytes: step.output };
      }
    };

    const cancel = async (): Promise<void> => {
      if (state.kind === 'Finished') return;
      finish({ kind: 'Sent', status });
      await reader.cancel();
    };
    return { kind: 'Open', status, headers: responseHeaders, read, cancel, received: () => responseBytes };
  };

  const open: OpenEgress = async (first, signal, onRecord, onSending) => hop(await loadSecrets(), first, 0, signal, onRecord, onSending);
  const { request, fetchFor } = egressOver(open, async (unroutableHop) => recordHop((await loadSecrets()).patterns, unroutableHop));

  return {
    request,
    fetchFor,
    open,
    usage: () => ({ session, perRole: [...perRole].map(([role, usage]) => ({ role, usage })) }),
    recordSpend: (role, amount) => {
      charge(role, { requests: 0, bytes: 0, spend: amount });
    },
    redactor: async () => {
      const loaded = await loadSecrets();
      // Without every secret's value nothing can be shown to be free of them.
      if (loaded.unavailable.kind === 'Some') throw new Error(`egress: secret ${loaded.unavailable.value} could not be read or cannot be attached as it is, so nothing can be redacted`);
      return (text) => {
        const redacted = redactTextWith(loaded.patterns, text);
        return { text: redacted.text, redactions: redacted.redactions };
      };
    },
  };
}
