// The egress proxy (design section 24): the imperative shell around the pure
// decisions in `../pure`. It reads secrets, calls the transport, keeps the usage
// counters and decides nothing itself.
//
// `request` and `fetchFor` share one path, `hop`: every request and every
// redirect is decided by `decideHop`, the secret is attached immediately before
// the transport is called, and the response leaves through the redactor. A
// binding that names a minted credential has its token from the mint, which
// the host gives every proxy it makes (24.3).

import { absurd, concatBytes, credentialInputs, HANDED_OUT_MAX_LIFETIME_MS, HTTP_METHODS, isNonEmpty, LOCAL_PATH, LOCAL_SUFFIX, MediaType, none, OCTET_STREAM, some } from '@fwa/core';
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
  MintedCredential,
  NonEmptyArray,
  Option,
  RoleName,
  SecretId,
} from '@fwa/core';
import {
  addUsage,
  attachSecret,
  boundSecret,
  checkBudgets,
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
  isRedirectStatus,
  malformedHeader,
  matchRule,
  parseHttpsUrl,
  recordHop,
  redactTextWith,
  redirectStep,
  requestSize,
  returnableHeaders,
  usageOfRecord,
  ZERO_USAGE,
} from '../pure/index.ts';
import type { Hop, RedirectStep, SecretValue } from '../pure/index.ts';
import type { MintedToken } from './exchange.ts';
import type { CredentialMint, ExchangeWatch, HandedOutToken } from './mint.ts';
import { checkHandedOutSeal, sealHandedOut } from './seal.ts';
import type { Secrets } from './secrets.ts';
import type { Transport, TransportResponse } from './transport.ts';

export interface EgressUsageSnapshot {
  readonly session: EgressUsage;
  readonly perRole: readonly { readonly role: RoleName; readonly usage: EgressUsage }[];
}

/** Without a dedicated local transport the proxy refuses loopback model routes. */
export interface EgressProxyOptions {
  readonly parameters: EgressParameters;
  readonly secrets: Secrets;
  readonly transport: Transport;
  /** Only a host with explicit local model routes supplies this transport. */
  readonly localModels?: Transport;
  /** Where minted credentials' tokens come from: the host's one mint, shared by every proxy it makes. */
  readonly mint: CredentialMint;
  /** The counters to continue from: zero for a new session, the logged totals after a recovery. */
  readonly initialUsage: EgressUsageSnapshot;
  /**
   * Tokens handed out before this proxy was made, as the logs record them, or
   * as the host a relay serves sends them with a call (E4.2). Each whose seal
   * holds is held by the mint until it expires, so that it is looked for and
   * redacted as the ones it hands out itself; one whose seal does not is
   * dropped. None for a proxy that reads no log and serves no agent.
   */
  readonly handedOut: readonly HandedOutToken[];
}

/**
 * What a session opened again had done through its egress, as its logs
 * record it: what it used of its budgets (E9), and the tokens handed out to
 * its agents (E4.2). A proxy made for it continues from these.
 */
export interface RecoveredEgress {
  readonly usage: EgressUsageSnapshot;
  readonly handedOut: readonly HandedOutToken[];
}

/** An agent's request for the token of a credential the configuration hands out (24.3). */
export interface HandOutRequest {
  readonly caller: EgressCaller;
  readonly role: RoleName;
  readonly credential: SecretId;
}

export type HandOutAnswer =
  /** `expiresAt` is when the token stops working, in milliseconds since the epoch; `seal` is the proxy's (`seal.ts`). */
  | { readonly kind: 'HandedOut'; readonly token: string; readonly expiresAt: number; readonly seal: string }
  | { readonly kind: 'Withheld'; readonly detail: string };

/** A hand-out, with the records of the proxy's own request for a new token, when it made one. */
export type HandOutOutcome = HandOutAnswer & { readonly records: readonly EgressRecord[] };

/** A hand-out whose records are told as they are made, as `OpenEgress` tells a request's. */
export type OpenHandOut = (
  request: HandOutRequest,
  signal: AbortSignal,
  onRecord: (record: EgressRecord) => void,
  onSending: (record: EgressRecord) => void,
) => Promise<HandOutAnswer>;

/**
 * How much longer than an hour a token handed out may seem to live, for a
 * clock here that is behind the issuer's: GitHub makes its tokens live exactly
 * an hour by its own clock.
 */
export const HAND_OUT_CLOCK_LEEWAY_MS = 300_000;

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
  /**
   * The current token of a minted credential, for an agent of a role the
   * configuration hands it out to, with at most an hour to live (24.3). A
   * stored secret is never handed out. Never rejects for a domain failure.
   */
  readonly handOut: (request: HandOutRequest, signal: AbortSignal) => Promise<HandOutOutcome>;
  /**
   * Tokens another proxy handed out, as another session in the same named
   * sandbox was told them (E4.2): each whose seal holds is looked for and
   * redacted from then on, as `handedOut` at the start.
   */
  readonly remember: (tokens: readonly HandedOutToken[]) => void;
}

/**
 * The proxy with its streamed form in the open: what a relay serves from
 * (24.4). `onRecord` is called as for `fetchFor`.
 */
export interface StreamingEgressProxy extends EgressProxy {
  readonly open: OpenEgress;
  readonly openHandOut: OpenHandOut;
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
  /** The secrets of the store the proxy uses: those bindings name, and those credentials are minted from. */
  readonly values: readonly SecretValue[];
  /** Why the proxy cannot work: a secret it uses could not be read, or a bound one cannot be attached as it is. */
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
 * What a redirect does to a request (24.2): `Follow` makes the redirect a new
 * request, decided by the rules like any other; `Return` gives the caller the
 * redirect itself, as the answer, for a caller that asked fetch for
 * `redirect: 'manual'` or `'error'`, such as the git tools (7.5).
 */
export type RedirectMode = 'Follow' | 'Return';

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
  redirects: RedirectMode,
) => Promise<EgressStream>;

/** The redirect error of a fetch whose caller asked for `redirect: 'error'`. */
export function redirectRefused(status: number): string {
  return `the answer is a redirect (${String(status)}), and the request asked for none to be followed`;
}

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
      'Follow',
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

      // As WHATWG fetch: `follow` follows, here under the rules; `manual` answers with the redirect; `error` fails on one.
      const opened = await open(egressRequest, signal, onRecord, unnoticed, prepared.redirect === 'follow' ? 'Follow' : 'Return');
      if (opened.kind === 'Denied') throw new EgressDeniedError(opened.denial);
      if (opened.kind === 'TransportFailed') throw failure(opened.detail);
      if (prepared.redirect === 'error' && isRedirectStatus(opened.status)) {
        await opened.cancel();
        throw new EgressTransportError(redirectRefused(opened.status));
      }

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
  const { parameters, secrets, transport, mint } = options;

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

  const credentialOf = (id: SecretId): MintedCredential | undefined => parameters.credentials.find((credential) => credential.id === id);
  const inputIds = parameters.credentials.flatMap(credentialInputs);
  const secretIds: SecretId[] = [];
  for (const id of [...parameters.bindings.map((binding) => binding.secret), ...inputIds]) {
    if (credentialOf(id) === undefined && !secretIds.includes(id)) secretIds.push(id);
  }

  /**
   * Reads every secret of the store the proxy uses. Values live only in the
   * returned object, for one logical request. A credential's input is never
   * attached, so only a bound secret has to be one a header can carry.
   */
  const readSecrets = async (): Promise<Loaded> => {
    const reads = await Promise.all(secretIds.map(async (id) => ({ id, read: await secrets.read(id) })));
    const values: SecretValue[] = [];
    let unavailable: Option<SecretId> = none;
    for (const { id, read } of reads) {
      if (read.ok && read.value !== '' && (inputIds.includes(id) || isAttachableSecret(parameters.bindings, id, read.value))) {
        values.push({ id, value: read.value });
      } else if (unavailable.kind === 'None') {
        unavailable = some(id);
      }
    }
    return { values, unavailable };
  };

  /**
   * Tokens handed out elsewhere, held by the mint once their seals are
   * checked. Every request reads the secrets first, and waits for the tokens
   * given before it, so that none is sent before the tokens it might carry
   * are looked for.
   */
  let remembered: Promise<void> = Promise.resolve();
  const remember = (tokens: readonly HandedOutToken[]): void => {
    if (tokens.length === 0) return;
    remembered = remembered.then(async () => {
      const loaded = await readSecrets();
      const checked: HandedOutToken[] = [];
      for (const token of tokens) {
        const credential = credentialOf(token.credential);
        // Without the credential, or the secret it is minted from, a seal cannot be checked, and nothing unchecked is held.
        if (credential === undefined) continue;
        const [input] = credentialInputs(credential);
        const value = loaded.values.find((secret) => secret.id === input)?.value;
        if (value !== undefined && (await checkHandedOutSeal(value, token.credential, token.value, token.expiresAt, token.seal))) checked.push(token);
      }
      mint.remember(checked);
    }).catch(() => {
      // A batch that could not be checked is not held; the requests after it must not fail for it.
    });
  };
  remember(options.handedOut);

  const loadSecrets = async (): Promise<Loaded> => {
    const loaded = await readSecrets();
    await remembered;
    return loaded;
  };

  /** Every secret value the proxy holds now: those of the store, and every token minted that has not expired. */
  const known = (loaded: Loaded): readonly SecretValue[] => [...loaded.values, ...mint.held()];

  const secretValue = (loaded: Loaded, id: SecretId): string => {
    const found = loaded.values.find((secret) => secret.id === id);
    if (found === undefined) throw new Error(`egress: secret ${id} was not loaded`);
    return found.value;
  };

  const inputOf = (loaded: Loaded, credential: MintedCredential): string => {
    const [input] = credentialInputs(credential);
    if (input === undefined) throw new Error(`egress: credential ${credential.id} has no input`);
    return secretValue(loaded, input);
  };

  /** Records and charges the requests for a token that a caller's request made. */
  const watchFor = (caller: EgressCaller, role: RoleName, credential: SecretId, loaded: Loaded, emit: (record: EgressRecord) => void, sending: (record: EgressRecord) => void): ExchangeWatch => ({
    sending: (exchange, input) => {
      sending(
        recordHop(compileSecretPatterns(known(loaded)), {
          kind: 'Exchange',
          caller,
          role,
          credential,
          input,
          method: exchange.method,
          url: exchange.url,
          disposition: { kind: 'TransportFailed', detail: 'the request was sent and its end was not recorded' },
          requestBytes: exchange.countedBytes,
          responseBytes: 0,
        }),
      );
    },
    ended: (exchange) => {
      const record = recordHop(compileSecretPatterns(known(loaded)), {
        kind: 'Exchange',
        caller,
        role,
        credential,
        input: exchange.input,
        method: exchange.request.method,
        url: exchange.request.url,
        disposition: exchange.disposition,
        requestBytes: exchange.request.countedBytes,
        responseBytes: exchange.responseBytes,
      });
      charge(role, usageOfRecord(record));
      emit(record);
    },
  });

  const hop = async (
    loaded: Loaded,
    request: EgressRequest,
    redirectsFollowed: number,
    signal: AbortSignal,
    emit: (record: EgressRecord) => void,
    sending: (record: EgressRecord) => void,
    redirects: RedirectMode,
  ): Promise<EgressStream> => {
    let values = known(loaded);
    let patterns = compileSecretPatterns(values);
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

    let decision = decideHop(parameters, request, { session, role: roleUsage(request.role) }, values, redirectsFollowed);
    if (decision.kind === 'Deny') {
      return refuse({ kind: 'NotSent', request, rule: decision.rule, refusal: { kind: 'Denied', denial: decision.denial } });
    }
    const local = request.url.host.endsWith(LOCAL_SUFFIX);
    const send = local ? options.localModels : transport;
    if (!send || (local && (request.caller.kind !== 'Model' || redirectsFollowed !== 0 ||
      request.method !== 'POST' || request.url.path !== LOCAL_PATH || request.url.query !== '' || decision.binding.kind !== 'None'))) {
      return refuse({ kind: 'NotSent', request, rule: some(decision.rule), refusal: {
        kind: 'Denied', denial: { kind: 'MalformedUrl', url: formatHttpsUrl(request.url), detail: 'local routes accept only direct, keyless model requests on supported hosts' },
      } });
    }
    // A minted credential's token is had only for a request that would be sent with it.
    const credential = decision.binding.kind === 'Some' ? credentialOf(decision.binding.value.secret) : undefined;
    let minted: Option<MintedToken> = none;
    if (credential !== undefined) {
      const watch = watchFor(request.caller, request.role, credential.id, loaded, emit, sending);
      const token = await mint.token(credential, inputOf(loaded, credential), watch, signal);
      values = known(loaded);
      patterns = compileSecretPatterns(values);
      if (!token.ok) {
        return refuse({
          kind: 'NotSent',
          request,
          rule: some(decision.rule),
          refusal: { kind: 'Denied', denial: { kind: 'CredentialUnavailable', secret: credential.id, detail: token.error } },
        });
      }
      minted = some(token.value);
      // Decided again, with the token among the values looked for, and the budgets as they are now.
      decision = decideHop(parameters, request, { session, role: roleUsage(request.role) }, values, redirectsFollowed);
      if (decision.kind === 'Deny') {
        return refuse({ kind: 'NotSent', request, rule: decision.rule, refusal: { kind: 'Denied', denial: decision.denial } });
      }
    }
    // From the last decision to the charge there is no `await`: two requests cannot both take the last of a budget.
    const { rule, binding } = decision;
    const forwardable = forwardableHeaders(request.headers);
    const headers =
      binding.kind === 'Some'
        ? attachSecret(forwardable, binding.value.attach, minted.kind === 'Some' ? minted.value.value : secretValue(loaded, binding.value.secret))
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
      response = await send({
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
    // A token the upstream no longer takes is not used again: the next request gets a new one.
    if (status === 401 && credential !== undefined && minted.kind === 'Some') mint.invalidate(credential, minted.value.value);
    // Part of a response could hold part of a reflected secret, which the redactor cannot recognise (E7).
    if (status === 206 && binding.kind === 'Some') {
      try {
        await response.body.cancel();
      } catch {
        // Refused whether or not the body could be cancelled.
      }
      return refuse(sent({ kind: 'Denied', denial: { kind: 'PartialResponse' } }));
    }

    const redirect: RedirectStep = !local && redirects === 'Follow' ? redirectStep(request, status, response.headers) : { kind: 'NotRedirect' };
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
      return hop(loaded, redirect.request, redirectsFollowed + 1, signal, emit, sending, redirects);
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

  const open: OpenEgress = async (first, signal, onRecord, onSending, redirects) => hop(await loadSecrets(), first, 0, signal, onRecord, onSending, redirects);
  const { request, fetchFor } = egressOver(open, async (unroutableHop) => recordHop(compileSecretPatterns(known(await loadSecrets())), unroutableHop));

  const openHandOut: OpenHandOut = async (asked, signal, onRecord, onSending) => {
    const loaded = await loadSecrets();
    const withheld = (detail: string): HandOutAnswer => ({ kind: 'Withheld', detail: redactTextWith(compileSecretPatterns(known(loaded)), detail).text });
    const credential = credentialOf(asked.credential);
    if (credential === undefined) return withheld(`there is no credential ${asked.credential}: only a minted credential's token is handed out, never a stored secret`);
    if (credential.handOut.kind === 'Never') return withheld(`the configuration hands out no token of credential ${credential.id}: the proxy attaches it to the requests its bindings cover`);
    if (!credential.handOut.roles.includes(asked.role)) return withheld(`the configuration does not hand the token of credential ${credential.id} out to role ${asked.role}`);
    if (loaded.unavailable.kind === 'Some') return withheld(describeDenial({ kind: 'SecretUnavailable', secret: loaded.unavailable.value }));
    // A new token may have to be asked for, and that request is charged to the role.
    const overBudget = checkBudgets(parameters.budgets, asked.role, { session, role: roleUsage(asked.role) }, 0);
    if (overBudget.kind === 'Some') return withheld(describeDenial(overBudget.value));
    const watch = watchFor(asked.caller, asked.role, credential.id, loaded, onRecord, onSending);
    const token = await mint.token(credential, inputOf(loaded, credential), watch, signal);
    if (!token.ok) return withheld(describeDenial({ kind: 'CredentialUnavailable', secret: credential.id, detail: token.error }));
    const remaining = token.value.expiresAt - mint.now();
    if (remaining > HANDED_OUT_MAX_LIFETIME_MS + HAND_OUT_CLOCK_LEEWAY_MS) {
      return withheld(`the token of credential ${credential.id} lives ${String(Math.ceil(remaining / 60_000))} minutes more, and a token is handed out only with at most ${String(HANDED_OUT_MAX_LIFETIME_MS / 60_000)} minutes to live`);
    }
    const seal = await sealHandedOut(inputOf(loaded, credential), credential.id, token.value.value, token.value.expiresAt);
    return { kind: 'HandedOut', token: token.value.value, expiresAt: token.value.expiresAt, seal };
  };
  const handOut: EgressProxy['handOut'] = async (asked, signal) => {
    const records: EgressRecord[] = [];
    const answer = await openHandOut(asked, signal, (record) => records.push(record), unnoticed);
    return { ...answer, records };
  };

  return {
    request,
    fetchFor,
    open,
    openHandOut,
    usage: () => ({ session, perRole: [...perRole].map(([role, usage]) => ({ role, usage })) }),
    recordSpend: (role, amount) => {
      charge(role, { requests: 0, bytes: 0, spend: amount });
    },
    handOut,
    remember,
    redactor: async () => {
      const loaded = await loadSecrets();
      // Without every secret's value nothing can be shown to be free of them.
      if (loaded.unavailable.kind === 'Some') throw new Error(`egress: secret ${loaded.unavailable.value} could not be read or cannot be attached as it is, so nothing can be redacted`);
      const patterns = compileSecretPatterns(known(loaded));
      return (text) => {
        const redacted = redactTextWith(patterns, text);
        return { text: redacted.text, redactions: redacted.redactions };
      };
    },
  };
}
