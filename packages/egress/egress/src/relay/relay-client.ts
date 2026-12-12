// The egress proxy of an agent that holds no secret (design 24.4, `relay`
// mode): every request is handed to the relay, which decides, attaches the
// secret and sends it. This side decides nothing and holds no rule that
// matters; it turns the relay's frames back into the proxy's two forms and
// passes on the record of every hop, so that each one is logged with the
// agent's own events (E8).
//
// A call the relay never answers, or answers with something that is not its
// protocol, has no record from the relay. One is written here, so that such a
// request is in the log too. So is a hop the relay said it was sending whose
// record never arrives, because the body was abandoned or the connection to
// the relay ended: it was sent, and is counted as sent (E8, E9).

import { parseJson } from '@fwa/codec';
import { absurd, none } from '@fwa/core';
import type { EgressDisposition, EgressParameters, EgressRecord, EgressRequest, EgressUsage, Option, RoleName } from '@fwa/core';
import { addUsage, compileSecretPatterns, matchRule, recordHop, usageOfRecord, ZERO_USAGE } from '../pure/index.ts';
import { egressOver } from '../proxy/proxy.ts';
import type { EgressBodyEvent, EgressProxy, EgressStream, EgressUsageSnapshot, HandOutOutcome, OpenEgress } from '../proxy/proxy.ts';
import type { HandedOutToken } from '../proxy/mint.ts';
import { RELAY_PATH, RELAY_PROTOCOL_VERSION, relayCall, relayFrame } from './relay-protocol.ts';
import type { RelayAsk, RelayFrame } from './relay-protocol.ts';

/** Every option is required; nothing has a default (principle 3). */
export interface RelayClientOptions {
  /** The relay's origin, as the configuration names it. */
  readonly relay: string;
  /** The relay token, read at each call. It is the relay's credential and no upstream's. */
  readonly token: () => string;
  /** The network. In a browser the page's policy lets it reach the relay and nothing else. */
  readonly fetch: typeof fetch;
  /**
   * The egress rules as the agent's own configuration states them. They are
   * used for one thing: to name the rule in a record this side has to write
   * itself. The relay decides by its own.
   */
  readonly parameters: EgressParameters;
  /** The counters to continue from: zero for a new session, the logged totals after a recovery. */
  readonly initialUsage: EgressUsageSnapshot;
  /**
   * The tokens handed out to the session's agents, as its log records them.
   * Each call carries those that have not expired, with those handed out
   * since, so that a relay started again looks for them (E4.2).
   */
  readonly handedOut: readonly HandedOutToken[];
  /** The clock tokens are timed by, in milliseconds since the epoch. */
  readonly now: () => number;
  /**
   * The W3C `traceparent` of the span a request is made in, if it is in one:
   * sent with the call, so the relay's signals join the agent's trace (OB2).
   */
  readonly traceparent: (request: EgressRequest) => Option<string>;
}

/** The longest refusal text of the relay that is kept. */
const REFUSAL_TEXT_LIMIT = 300;

type Step = { readonly kind: 'Frame'; readonly frame: RelayFrame } | { readonly kind: 'Broken'; readonly detail: string };

/** Reads the relay's answer a frame at a time. Everything in it is parsed as untrusted input. */
function frameReader(body: ReadableStream<Uint8Array>): { readonly next: () => Promise<Step>; readonly cancel: () => Promise<void> } {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffered = '';
  let done = false;
  const next = async (): Promise<Step> => {
    for (;;) {
      const end = buffered.indexOf('\n');
      if (end >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        const frame = parseJson(relayFrame, line);
        if (!frame.ok) return { kind: 'Broken', detail: `the relay sent something that is not its protocol at ${frame.error.path}` };
        return { kind: 'Frame', frame: frame.value };
      }
      if (done) return { kind: 'Broken', detail: 'the connection to the relay ended before the response did' };
      try {
        const chunk = await reader.read();
        if (chunk.done) done = true;
        else buffered += decoder.decode(chunk.value, { stream: true });
      } catch (cause) {
        return { kind: 'Broken', detail: `the connection to the relay failed: ${cause instanceof Error ? cause.message : 'no reason given'}` };
      }
    }
  };
  return { next, cancel: () => reader.cancel().catch(() => undefined) };
}

function traceHeader(traceparent: Option<string>): { readonly traceparent?: string } {
  return traceparent.kind === 'Some' ? { traceparent: traceparent.value } : {};
}

export function relayEgressProxy(options: RelayClientOptions): EgressProxy {
  const endpoint = `${options.relay}${RELAY_PATH}`;
  // No secret is here to be redacted: the relay has already done it.
  const noSecrets = compileSecretPatterns([]);

  let session = options.initialUsage.session;
  const perRole = new Map<RoleName, EgressUsage>();
  for (const entry of options.initialUsage.perRole) {
    if (perRole.has(entry.role)) throw new Error(`egress: initial usage names role ${entry.role} twice`);
    perRole.set(entry.role, entry.usage);
  }
  const charge = (role: RoleName, delta: EgressUsage): void => {
    session = addUsage(session, delta);
    perRole.set(role, addUsage(perRole.get(role) ?? ZERO_USAGE, delta));
  };
  const usage = (): EgressUsageSnapshot => ({ session, perRole: [...perRole].map(([role, used]) => ({ role, usage: used })) });
  /** The tokens handed out that each call carries. The relay checks their seals: nothing here is trusted by it. */
  let handedOut: readonly HandedOutToken[] = [];
  const remember = (tokens: readonly HandedOutToken[]): void => {
    const now = options.now();
    handedOut = [...handedOut, ...tokens.filter((token) => !handedOut.some((held) => held.value === token.value))].filter((token) => token.expiresAt > now);
  };
  remember(options.handedOut);

  const live = (): readonly HandedOutToken[] => {
    const now = options.now();
    handedOut = handedOut.filter((token) => token.expiresAt > now);
    return handedOut;
  };

  /** Makes one call; a relay that could not be reached or refused the call is the error. */
  const call = async (ask: RelayAsk, traceparent: Option<string>, signal: AbortSignal): Promise<{ readonly ok: true; readonly body: ReadableStream<Uint8Array> } | { readonly ok: false; readonly detail: string }> => {
    let response: Response;
    try {
      response = await options.fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token()}`, 'content-type': 'application/json', ...traceHeader(traceparent) },
        body: relayCall.encode({ version: RELAY_PROTOCOL_VERSION, usage: usage(), handedOut: live(), ask }),
        signal,
        // The relay is another origin; nothing of this origin's is sent to it but the token above.
        credentials: 'omit',
        redirect: 'error',
      });
    } catch (cause) {
      return { ok: false, detail: `the relay could not be reached: ${cause instanceof Error ? cause.message : 'no reason given'}` };
    }
    if (response.status !== 200 || response.body === null) {
      const said = await response.text().catch(() => '');
      return { ok: false, detail: `the relay refused the call (${response.status}): ${said.trim().slice(0, REFUSAL_TEXT_LIMIT)}` };
    }
    return { ok: true, body: response.body };
  };

  const open: OpenEgress = async (request: EgressRequest, signal, onRecord, onSending, redirects): Promise<EgressStream> => {
    // Counted as the relay's proxy charged it, and as the session's log will count it when the session is reopened (E9).
    let recordedAny = false;
    const note = (record: EgressRecord): void => {
      recordedAny = true;
      charge(record.role, usageOfRecord(record));
      onRecord(record);
    };
    const unanswered = (detail: string): { readonly kind: 'TransportFailed'; readonly detail: string } => {
      note(
        recordHop(noSecrets, {
          kind: 'NotSent',
          request,
          rule: matchRule(options.parameters.rules, request.role, request.method, request.url),
          refusal: { kind: 'TransportFailed', detail },
        }),
      );
      return { kind: 'TransportFailed', detail };
    };

    const called = await call({ kind: 'Egress', request, redirects }, options.traceparent(request), signal);
    if (!called.ok) return unanswered(called.detail);

    const frames = frameReader(called.body);
    // The hop the relay said it was sending and has not recorded yet, and its response bytes so far.
    let unended: EgressRecord | undefined = undefined;
    let received = 0;
    const recorded = (record: EgressRecord): void => {
      unended = undefined;
      note(record);
    };
    /** Records the hop in flight as it ended here, since the relay's record of it will not arrive (E8, E9). */
    const endHere = (disposition: EgressDisposition): void => {
      if (unended === undefined) return;
      recorded({ ...unended, responseBytes: received, disposition });
    };
    let finished = false;
    const broken = async (detail: string): Promise<{ readonly kind: 'TransportFailed'; readonly detail: string }> => {
      finished = true;
      await frames.cancel();
      endHere({ kind: 'TransportFailed', detail });
      // Every request leaves a record, even one the relay never answered.
      return recordedAny ? { kind: 'TransportFailed', detail } : unanswered(detail);
    };
    for (;;) {
      const step = await frames.next();
      if (step.kind === 'Broken') return broken(step.detail);
      const frame = step.frame;
      if (frame.kind === 'Record') {
        recorded(frame.record);
        continue;
      }
      if (frame.kind === 'Sending') {
        unended = frame.record;
        received = frame.record.responseBytes;
        onSending(frame.record);
        continue;
      }
      if (frame.kind === 'Refused') return { kind: 'Denied', denial: frame.denial };
      if (frame.kind === 'Failed') return { kind: 'TransportFailed', detail: frame.detail };
      if (frame.kind === 'Token' || frame.kind === 'Withheld') return broken('the relay answered a request with a token');
      if (frame.kind !== 'Head') return broken('the relay sent a response body before its status');
      const status = frame.status;
      received = frame.received;
      const read = async (): Promise<EgressBodyEvent> => {
        if (finished) throw new Error('egress: a response body was read after it ended');
        for (;;) {
          const next = await frames.next();
          if (next.kind === 'Broken') return { kind: 'Failed', detail: (await broken(next.detail)).detail };
          switch (next.frame.kind) {
            case 'Record':
              recorded(next.frame.record);
              break;
            case 'Chunk':
              received = next.frame.received;
              return { kind: 'Chunk', bytes: next.frame.bytes };
            case 'End':
              finished = true;
              return { kind: 'End' };
            case 'Refused':
              finished = true;
              return { kind: 'Refused', denial: next.frame.denial };
            case 'Failed':
              finished = true;
              return { kind: 'Failed', detail: next.frame.detail };
            case 'Head':
            case 'Sending':
              return { kind: 'Failed', detail: (await broken('the relay sent a second response')).detail };
            case 'Token':
            case 'Withheld':
              return { kind: 'Failed', detail: (await broken('the relay answered a request with a token')).detail };
          }
        }
      };
      const cancel = async (): Promise<void> => {
        if (finished) return;
        finished = true;
        // As the proxy records an abandoned body: sent, with what had been received.
        endHere({ kind: 'Sent', status });
        await frames.cancel();
      };
      return { kind: 'Open', status, headers: frame.headers, read, cancel, received: () => received };
    }
  };

  const { request, fetchFor } = egressOver(open, (hop) => Promise.resolve(recordHop(noSecrets, hop)));

  // The relay mints and decides; this side passes on what it says, and records the relay's own request for a token.
  const handOut: EgressProxy['handOut'] = async (asked, signal) => {
    const records: EgressRecord[] = [];
    const note = (record: EgressRecord): void => {
      charge(record.role, usageOfRecord(record));
      records.push(record);
    };
    // The request for a token the relay said it was sending, whose record has not arrived.
    let unended: EgressRecord | undefined = undefined;
    const withheld = (detail: string): HandOutOutcome => {
      if (unended !== undefined) note({ ...unended, disposition: { kind: 'TransportFailed', detail } });
      return { kind: 'Withheld', detail, records };
    };
    const called = await call({ kind: 'HandOut', request: asked }, none, signal);
    if (!called.ok) return withheld(called.detail);
    const frames = frameReader(called.body);
    for (;;) {
      const step = await frames.next();
      if (step.kind === 'Broken') {
        await frames.cancel();
        return withheld(step.detail);
      }
      const frame = step.frame;
      switch (frame.kind) {
        case 'Record':
          unended = undefined;
          note(frame.record);
          break;
        case 'Sending':
          unended = frame.record;
          break;
        case 'Token':
          await frames.cancel();
          remember([{ credential: asked.credential, value: frame.token, expiresAt: frame.expiresAt, seal: frame.seal }]);
          return { kind: 'HandedOut', token: frame.token, expiresAt: frame.expiresAt, seal: frame.seal, records };
        case 'Withheld':
          await frames.cancel();
          return withheld(frame.detail);
        case 'Head':
        case 'Chunk':
        case 'End':
        case 'Refused':
        case 'Failed':
          await frames.cancel();
          return withheld('the relay answered a request for a token with a response');
        default:
          return absurd(frame);
      }
    }
  };

  return {
    request,
    fetchFor,
    handOut,
    remember,
    usage,
    recordSpend: (role, amount) => {
      charge(role, { requests: 0, bytes: 0, spend: amount });
    },
    // No secret value is ever on this side: the relay attaches them and removes them from what comes back.
    // So there is nothing here to replace, and the relay still refuses a request body that holds one.
    redactor: () => Promise.resolve((text) => ({ text, redactions: 0 })),
  };
}
