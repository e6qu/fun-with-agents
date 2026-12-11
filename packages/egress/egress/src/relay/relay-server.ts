// The relay (design 24.4): the egress proxy for an agent in a browser, served
// over HTTP. It is written against the standard Request and Response; a host
// with an HTTP server serves it.
//
// It must not be an open proxy with the owner's keys. What it checks, in order:
//
//   - the path: there is one;
//   - the `Origin` header: exactly the app origin it was started for. Only that
//     origin is given cross-origin headers, so a page anywhere else can neither
//     read an answer nor send the token header at all;
//   - the token: every call presents it, and it is compared by digest in
//     constant time. The browser holds it; it is the relay's own credential and
//     opens no upstream by itself;
//   - the size of the call, and how many calls are open at once;
//   - the call itself, parsed as untrusted input.
//
// The rules, the bindings, the budgets and the secrets are the options given
// here, which the host reads from its own configuration and environment.
// Nothing a caller sends can add to them. The one thing taken from the caller
// is what its session has used so far, to hold the budgets against, and the
// tokens handed out to it, which are held only once the relay's seal on each
// is checked: the relay keeps no session between calls, so a relay that is
// restarted loses nothing. What it does keep is the host's mint, whose tokens
// every call shares (24.3).

import { parseJson } from '@fwa/codec';
import { none, some } from '@fwa/core';
import type { EgressParameters, EgressRecord, Option } from '@fwa/core';
import { createEgressProxy } from '../proxy/proxy.ts';
import type { StreamingEgressProxy } from '../proxy/proxy.ts';
import type { CredentialMint } from '../proxy/mint.ts';
import { RELAY_PATH, RELAY_PROTOCOL_VERSION, relayCall, relayFrame } from './relay-protocol.ts';
import type { RelayCall, RelayFrame } from './relay-protocol.ts';
import type { Secrets } from '../proxy/secrets.ts';
import type { Transport } from '../proxy/transport.ts';

/** The shortest token a relay accepts as its secret. */
export const MIN_RELAY_TOKEN_LENGTH = 32;

/** Every option is required; nothing has a default (principle 3). */
export interface RelayOptions {
  readonly parameters: EgressParameters;
  readonly secrets: Secrets;
  readonly transport: Transport;
  /** The host's mint, shared by every call: a token is asked for once and used until it is due for renewal. */
  readonly mint: CredentialMint;
  /** The one origin whose pages may call. */
  readonly appOrigin: string;
  readonly token: string;
  /** The largest call read, in bytes. */
  readonly maxRequestBytes: number;
  /** How many calls may be open at once. */
  readonly maxConcurrent: number;
  /**
   * What the host is told of each call, for its signals (31): a call refused
   * before it was read, and each hop's record. `traceparent` is the caller's,
   * as its header gave it, unparsed.
   */
  readonly observe: RelayObserver;
}

export interface RelayObserver {
  /** The host's clock, which times each hop for its span. */
  readonly now: () => number;
  readonly refused: (status: number, why: string, traceparent: Option<string>) => void;
  /** A hop is done; it began at `startMs`, by `now`. */
  readonly record: (record: EgressRecord, traceparent: Option<string>, startMs: number) => void;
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

async function bodyText(request: Request, limit: number): Promise<string | undefined> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      size += chunk.value.length;
      if (size > limit) {
        // Not waited for: the caller may never finish sending, and the refusal does not depend on it.
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    return undefined;
  }
}

export async function relayHandler(options: RelayOptions): Promise<(request: Request) => Promise<Response>> {
  if (options.token.length < MIN_RELAY_TOKEN_LENGTH) throw new Error(`the relay token must be at least ${MIN_RELAY_TOKEN_LENGTH} characters long`);
  if (!Number.isInteger(options.maxRequestBytes) || options.maxRequestBytes < 1) throw new Error('the relay needs a largest call size of at least one byte');
  if (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1) throw new Error('the relay needs room for at least one call at a time');
  const expected = await digest(options.token);
  const proxyFrom = (usage: RelayCall['usage'], handedOut: RelayCall['handedOut']): StreamingEgressProxy =>
    // The relay reads no log: the tokens handed out before it started come with each call, and its mint holds
    // those whose seals hold, with those it hands out itself (E4.2).
    createEgressProxy({ parameters: options.parameters, secrets: options.secrets, transport: options.transport, mint: options.mint, initialUsage: usage, handedOut });
  // Rules that cannot be used stop the relay from starting, not its first call.
  proxyFrom({ session: { requests: 0, bytes: 0, spend: 0 }, perRole: [] }, []);

  const cors = { 'access-control-allow-origin': options.appOrigin, vary: 'origin' };
  const plain = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  let open = 0;

  return async (request) => {
    // A hop begins when the call arrives, or when the hop before it ended, or when it is sent.
    let hopStart = options.observe.now();
    const header = request.headers.get('traceparent');
    const traceparent: Option<string> = header === null ? none : some(header);
    const refuse = (status: number, why: string, headers: { readonly [name: string]: string }): Response => {
      options.observe.refused(status, why, traceparent);
      return new Response(`${why}\n`, { status, headers: { ...plain, ...headers } });
    };
    const url = new URL(request.url);
    if (url.pathname !== RELAY_PATH) return refuse(404, `there is nothing at ${url.pathname}`, {});
    // A caller from anywhere else is told nothing it could read, and is given no cross-origin headers.
    if (request.headers.get('origin') !== options.appOrigin) return refuse(403, 'this relay does not serve that origin', {});
    if (request.method === 'OPTIONS') {
      // The preflight a browser sends before a call with the token header. It carries no token itself.
      return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'authorization, content-type, traceparent', 'access-control-max-age': '600' } });
    }
    if (request.method !== 'POST') return refuse(405, 'a call is a POST', cors);
    const authorization = request.headers.get('authorization');
    const presented = authorization !== null && authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined;
    if (presented === undefined || !sameBytes(await digest(presented), expected)) return refuse(401, 'the relay token is missing or wrong', { ...cors, 'www-authenticate': 'Bearer' });
    if (open >= options.maxConcurrent) return refuse(429, 'the relay has as many calls open as it allows', cors);

    open += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      open -= 1;
    };
    try {
      const text = await bodyText(request, options.maxRequestBytes);
      if (text === undefined) {
        release();
        return refuse(413, `a call is at most ${options.maxRequestBytes} bytes of UTF-8`, cors);
      }
      const call = parseJson(relayCall, text);
      if (!call.ok) {
        release();
        return refuse(400, `the call does not parse at ${call.error.path}: expected ${call.error.expected}`, cors);
      }
      if (call.value.version !== RELAY_PROTOCOL_VERSION) {
        release();
        return refuse(400, `this relay speaks version ${RELAY_PROTOCOL_VERSION} of its protocol, not ${call.value.version}`, cors);
      }
      let proxy: StreamingEgressProxy;
      try {
        proxy = proxyFrom(call.value.usage, call.value.handedOut);
      } catch (cause) {
        release();
        return refuse(400, cause instanceof Error ? cause.message : 'the usage in the call cannot be used', cors);
      }

      const encoder = new TextEncoder();
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined = undefined;
      /** False once the answer is closed, failed or cancelled: what the proxy still reports then has nowhere to go. */
      let live = true;
      const pending: RelayFrame[] = [];
      // Frames go out as they are made, not only when the agent reads: a hop that is being sent must be
      // known to the agent before its answer arrives, in case the answer never does (E8).
      const send = (frames: readonly RelayFrame[]): void => {
        pending.push(...frames);
        if (controller === undefined || !live || pending.length === 0) return;
        controller.enqueue(encoder.encode(pending.splice(0).map((frame) => `${relayFrame.encode(frame)}\n`).join('')));
      };
      const onRecord = (record: EgressRecord): void => {
        options.observe.record(record, traceparent, hopStart);
        hopStart = options.observe.now();
        send([{ kind: 'Record', record }]);
      };
      const onSending = (record: EgressRecord): void => {
        hopStart = options.observe.now();
        send([{ kind: 'Sending', record }]);
      };
      const answer = (body: ReadableStream<Uint8Array>): Response =>
        new Response(body, { status: 200, headers: { ...cors, 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no' } });

      const ask = call.value.ask;
      if (ask.kind === 'HandOut') {
        // A token handed out goes to the agent: that is what the configuration that hands it out is for (24.3).
        const answering = proxy.openHandOut(ask.request, request.signal, onRecord, onSending);
        return answer(
          new ReadableStream<Uint8Array>({
            start(started) {
              controller = started;
              send([]);
            },
            async pull(started) {
              try {
                const handed = await answering;
                send([handed.kind === 'HandedOut' ? { kind: 'Token', token: handed.token, expiresAt: handed.expiresAt, seal: handed.seal } : { kind: 'Withheld', detail: handed.detail }]);
                live = false;
                release();
                started.close();
              } catch (cause) {
                live = false;
                release();
                started.error(cause);
              }
            },
            cancel() {
              live = false;
              release();
            },
          }),
        );
      }

      const opening = proxy.open(ask.request, request.signal, onRecord, onSending, ask.redirects);
      let stream: Awaited<typeof opening> | undefined = undefined;
      let headSent = false;
      const body = new ReadableStream<Uint8Array>({
        start(started) {
          controller = started;
          send([]);
        },
        async pull(started) {
          const finish = (last: RelayFrame): void => {
            // The records come first: the last hop's is made as its body ends.
            send([last]);
            live = false;
            release();
            started.close();
          };
          try {
            stream ??= await opening;
            if (stream.kind === 'Denied') return finish({ kind: 'Refused', denial: stream.denial });
            if (stream.kind === 'TransportFailed') return finish({ kind: 'Failed', detail: stream.detail });
            if (!headSent) {
              headSent = true;
              send([{ kind: 'Head', status: stream.status, headers: stream.headers, received: stream.received() }]);
              return;
            }
            const event = await stream.read();
            switch (event.kind) {
              case 'Chunk':
                send([{ kind: 'Chunk', bytes: event.bytes, received: stream.received() }]);
                return;
              case 'End':
                return finish({ kind: 'End' });
              case 'Refused':
                return finish({ kind: 'Refused', denial: event.denial });
              case 'Failed':
                return finish({ kind: 'Failed', detail: event.detail });
            }
          } catch (cause) {
            live = false;
            release();
            started.error(cause);
          }
        },
        async cancel() {
          // The caller went away: the upstream is told. The hop's record cannot reach the caller now;
          // it writes its own from the frames it was sent.
          const ended = !live;
          live = false;
          release();
          if (ended) return;
          const current = stream ?? (await opening.catch(() => undefined));
          if (current !== undefined && current.kind === 'Open') await current.cancel().catch(() => undefined);
        },
      });
      return answer(body);
    } catch (cause) {
      release();
      throw cause;
    }
  };
}
