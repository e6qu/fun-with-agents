// The client protocol over a message channel (design 21.4), such as a
// WebSocket: one call per message from the client, one reply per message from
// the server, with the shapes and codecs of `client`. A host carries the
// messages and nothing more; what they mean is decided here, the same on every
// host that has such a channel.
//
// The token is the first message (`Hello`), never in an address or a cookie,
// and it is compared by digest in constant time as over HTTP. Nothing but
// `Hello` is read before it, and a client that does not send it in time is
// disconnected.
//
// A followed conversation is sent as fast as the carrier takes it and no
// faster: the next frame is taken only once the carrier has room. A client too
// slow to take frames is ended by the service with the reason (TooSlow), as
// over HTTP, and follows again from the last event it holds (A4). Nothing is
// sent unasked: there are no keep-alive messages.

import { err, none, ok, some } from '@fwa/core';
import type { Result } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import type { ClientService, Following } from './client.ts';
import type { Observer } from '../observability/observer.ts';
import { CLIENT_API_PREFIX, tokenDigest, tokenMatches } from './client-http.ts';

/** Where a host serves the channel, beside the HTTP routes: under the same versioned prefix. */
export const CLIENT_CHANNEL_PATH = `${CLIENT_API_PREFIX}channel`;

/** The largest message a client may send, as the largest body over HTTP. The protocol says it, so that a client can refuse a larger one itself. */
export const MAX_CHANNEL_MESSAGE_BYTES = client.MAX_CHANNEL_MESSAGE_BYTES;

/** How many calls may arrive behind `Hello` before the token is accepted. */
const MAX_EARLY_CALLS = 64;
/**
 * How much those calls may come to together, in UTF-16 code units (C1): as much
 * as one message, so a channel whose token is not yet accepted holds no more
 * than two messages, however many it sends.
 */
const MAX_EARLY_UNITS = MAX_CHANNEL_MESSAGE_BYTES;

/** How a channel is ended. The codes are WebSocket's (RFC 6455, 7.4.1). */
export type ChannelClose =
  /** The client broke the protocol: no `Hello`, the wrong token, or a message that does not parse. */
  | { readonly kind: 'PolicyViolation'; readonly reason: string }
  /** The server failed while answering; its logs say how. */
  | { readonly kind: 'ServerError'; readonly reason: string }
  /** Too many channels are waiting for their token: this one is ended at once, and may try again. */
  | { readonly kind: 'TryAgainLater'; readonly reason: string };

/** What the host gives the channel: a way to send one message and a way to end the channel. */
export interface ChannelCarrier {
  /**
   * Sends one message. Resolves once the carrier can take another without
   * holding more than it should; after the channel ends it resolves at once
   * and sends nothing.
   */
  readonly send: (text: string) => Promise<void>;
  readonly close: (close: ChannelClose) => void;
}

/** What the host tells the channel. */
export interface ChannelEnd {
  /** One whole message from the client. */
  readonly receive: (text: string) => void;
  /** The carrier is gone, however that came about. Every follow ends. */
  readonly closed: () => void;
}

export interface ClientChannelOptions {
  /** How long a client has, from connecting, to send `Hello`. */
  readonly helloDeadlineMs: number;
  /**
   * How many channels may be waiting for their token at once. One more is ended
   * at once (W1 of the security review): a client that never sends the token
   * holds a channel, its early calls and a timer until the deadline, and this
   * bounds how many such a server keeps. Admitted channels are not counted.
   */
  readonly maxWaiting: number;
  /** Where a channel that failed while answering is logged. */
  readonly log: Observer;
}

/**
 * Serves `service` to clients that present `token`. What is returned is called
 * once for each channel a client opens.
 */
export async function clientChannelHandler(service: ClientService, token: string, options: ClientChannelOptions): Promise<(carrier: ChannelCarrier) => ChannelEnd> {
  const expected = await tokenDigest(token);
  if (!Number.isSafeInteger(options.helloDeadlineMs) || options.helloDeadlineMs < 1) throw new Error(`helloDeadlineMs must be a positive whole number, not ${options.helloDeadlineMs}`);
  if (!Number.isSafeInteger(options.maxWaiting) || options.maxWaiting < 1) throw new Error(`maxWaiting must be a positive whole number, not ${options.maxWaiting}`);
  let waiting = 0;

  return (carrier) => {
    if (waiting >= options.maxWaiting) {
      carrier.close({ kind: 'TryAgainLater', reason: `${options.maxWaiting} channels are already waiting for their token` });
      return { receive: () => undefined, closed: () => undefined };
    }
    waiting += 1;
    let counted = true;
    const admitted = (): void => {
      if (counted) waiting -= 1;
      counted = false;
    };
    let state: 'Waiting' | 'Checking' | 'Open' | 'Gone' = 'Waiting';
    // A client may send calls right behind its Hello; they wait while the token is checked.
    const early: string[] = [];
    let earlyUnits = 0;

    const end = (close: ChannelClose): void => {
      if (state === 'Gone') return;
      gone();
      carrier.close(close);
    };
    const gone = (): void => {
      if (state === 'Gone') return;
      state = 'Gone';
      admitted();
      clearTimeout(deadline);
      calls.closeAll();
    };
    const deadline = setTimeout(() => {
      if (state === 'Waiting' || state === 'Checking') end({ kind: 'PolicyViolation', reason: `no Hello with the token within ${options.helloDeadlineMs} ms` });
    }, options.helloDeadlineMs);

    const send = (reply: client.ChannelReply): Promise<void> => (state === 'Gone' ? Promise.resolve() : carrier.send(client.channelReply.encode(reply)));
    const refuse = (id: number, error: client.ClientError): Promise<void> => send({ kind: 'Refused', id, error });
    const failed = (cause: unknown): void => {
      options.log.error(`a client channel failed: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);
      end({ kind: 'ServerError', reason: 'the server failed while answering; see its logs' });
    };

    const calls = channelCalls(service, send, failed);

    const handle = (text: string): void => {
      const parsed = parseJson(client.channelCall, text);
      if (!parsed.ok) {
        end({ kind: 'PolicyViolation', reason: `a message does not parse at ${parsed.error.path}: expected ${parsed.error.expected}` });
        return;
      }
      if (parsed.value.kind === 'Hello') {
        void refuse(0, { kind: 'BadRequest', detail: 'Hello is the first message only' });
        return;
      }
      calls.call(parsed.value);
    };

    return {
      receive: (text) => {
        if (state === 'Gone') return;
        if (state === 'Checking') {
          earlyUnits += text.length;
          if (early.length >= MAX_EARLY_CALLS) end({ kind: 'PolicyViolation', reason: `more than ${MAX_EARLY_CALLS} calls were sent before the token was accepted` });
          else if (earlyUnits > MAX_EARLY_UNITS) end({ kind: 'PolicyViolation', reason: `the calls sent before the token was accepted came to more than ${MAX_EARLY_UNITS} characters` });
          else early.push(text);
          return;
        }
        if (state === 'Open') {
          handle(text);
          return;
        }
        // Before the token, one message is read, and only as `Hello`. Whatever comes next waits for the check.
        state = 'Checking';
        const parsed = parseJson(client.channelCall, text);
        if (!parsed.ok || parsed.value.kind !== 'Hello') {
          void refuse(0, { kind: 'Unauthorized', detail: 'the first message must be {"kind":"Hello","token":"<token>"} with the token the server was started with' }).then(() =>
            end({ kind: 'PolicyViolation', reason: 'the first message was not Hello' }),
          );
          return;
        }
        tokenMatches(parsed.value.token, expected).then((matches) => {
          if (state !== 'Checking') return;
          if (!matches) {
            void refuse(0, { kind: 'Unauthorized', detail: 'the server refused that token' }).then(() => end({ kind: 'PolicyViolation', reason: 'the token was refused' }));
            return;
          }
          state = 'Open';
          admitted();
          clearTimeout(deadline);
          void send({ kind: 'Welcome', info: service.info() });
          for (const waiting of early.splice(0)) if (state === 'Open') handle(waiting);
        }, failed);
      },
      closed: gone,
    };
  };
}

/** A call on a channel whose client is admitted: anything but `Hello`. */
export type AdmittedCall = Exclude<client.ChannelCall, { readonly kind: 'Hello' }>;

/** The calls of one admitted channel, and its follows. */
export interface ChannelCalls {
  /** Answers one call. A failure while answering goes to `failed`. */
  readonly call: (request: AdmittedCall) => void;
  /** Ends every follow the channel has open. */
  readonly closeAll: () => void;
}

/**
 * What each call of an admitted channel does: the same for a WebSocket whose
 * client presented the token and for standard input and output, whose client
 * started this process (`fwa rpc`, and the dialects built on it).
 */
export function channelCalls(service: ClientService, send: (reply: client.ChannelReply) => Promise<void>, failed: (cause: unknown) => void): ChannelCalls {
  const follows = new Map<number, Following>();
  const answer = (id: number, value: client.ChannelAnswer): Promise<void> => send({ kind: 'Answer', id, answer: value });
  const refuse = (id: number, error: client.ClientError): Promise<void> => send({ kind: 'Refused', id, error });
  const pump = async (id: number, following: Following): Promise<void> => {
    for (;;) {
      const step = await following.next();
      if (step.kind === 'Ended') {
        follows.delete(id);
        await send({ kind: 'Ended', id, error: step.error.kind === 'Some' ? some(step.error.value) : none });
        return;
      }
      await send({ kind: 'Frame', id, frame: step.frame });
    }
  };

  const call = async (request: AdmittedCall): Promise<void> => {
    const id = request.id;
    if (id < 1) {
      await refuse(0, { kind: 'BadRequest', detail: 'a call needs an id of 1 or more' });
      return;
    }
    switch (request.kind) {
      case 'Follow': {
        if (follows.has(id)) return refuse(id, { kind: 'BadRequest', detail: `a follow with id ${id} is already open on this channel` });
        const following = service.follow(request.conversation, request.from);
        if (!following.ok) return refuse(id, following.error);
        follows.set(id, following.value);
        await answer(id, { kind: 'Following' });
        void pump(id, following.value).catch(failed);
        return;
      }
      case 'Unfollow':
        // Its `Ended` is sent by the follow's own pump. A follow that has already ended is not an error.
        follows.get(id)?.close();
        return;
      default: {
        const answered = await answerCall(service, request);
        return answered.ok ? answer(id, answered.value) : refuse(id, answered.error);
      }
    }
  };

  return {
    call: (request) => {
      call(request).catch(failed);
    },
    closeAll: () => {
      for (const following of follows.values()) following.close();
    },
  };
}

/** A call that is answered once, with no follow: every call but `Hello`, `Follow` and `Unfollow`. */
export type PlainCall = Exclude<AdmittedCall, { readonly kind: 'Follow' } | { readonly kind: 'Unfollow' }>;

/**
 * The answer to one plain call, or why it is refused: what a channel sends
 * back, and what the browser host's agent sends its page (7.3), so that every
 * carrier answers a call the same way.
 */
export async function answerCall(service: ClientService, request: PlainCall): Promise<Result<client.ChannelAnswer, client.ClientError>> {
  switch (request.kind) {
    case 'Session':
      return ok({ kind: 'Session', info: service.info() });
    case 'Conversations':
      return ok({ kind: 'Conversations', list: service.conversations() });
    case 'Graph':
      return ok({ kind: 'Graph', graph: service.graph() });
    case 'Page': {
      const page = service.page(request.conversation, request.from, request.limit);
      return page.ok ? ok({ kind: 'Page', page: page.value }) : err(page.error);
    }
    case 'Send': {
      const sent = service.send(request.request);
      return sent.ok ? ok({ kind: 'Sent' }) : err(sent.error);
    }
    case 'Stop':
      service.stop();
      return ok({ kind: 'Stopping' });
    case 'Records':
      return ok({ kind: 'Records', list: service.records() });
    case 'Record': {
      const kept = service.record(request.request);
      return kept.ok ? ok({ kind: 'Recorded', receipt: kept.value }) : err(kept.error);
    }
    case 'Files': {
      const listing = await service.files(request.conversation, request.path);
      return listing.ok ? ok({ kind: 'Files', listing: listing.value }) : err(listing.error);
    }
    case 'File': {
      const piece = await service.file(request.conversation, request.path, request.offset, request.length);
      return piece.ok ? ok({ kind: 'File', piece: piece.value }) : err(piece.error);
    }
    case 'Signals': {
      const read = await service.signals(request.query);
      return read.ok ? ok({ kind: 'Signals', list: read.value }) : err(read.error);
    }
    case 'Turns':
      return ok({ kind: 'Turns', list: await service.turns() });
    case 'TurnDiff': {
      const diff = await service.turnDiff(request.turn);
      return diff.ok ? ok({ kind: 'TurnDiff', diff: diff.value }) : err(diff.error);
    }
    case 'Rewind': {
      const rewound = await service.rewind(request.turn);
      return rewound.ok ? ok({ kind: 'Rewound', turn: rewound.value }) : err(rewound.error);
    }
    case 'Commands':
      return ok({ kind: 'Commands', list: await service.commands() });
    case 'Command': {
      const sent = await service.command(request.request);
      return sent.ok ? ok({ kind: 'CommandSent', sent: sent.value }) : err(sent.error);
    }
    case 'Models':
      return ok({ kind: 'Models', models: service.models() });
    case 'ChangeModel': {
      const changed = service.changeModel(request.model);
      return changed.ok ? ok({ kind: 'ModelChanging', model: changed.value }) : err(changed.error);
    }
    case 'Decisions':
      return ok({ kind: 'Decisions', decisions: service.decisions() });
    case 'ChangeDecisions': {
      const changed = service.changeDecisions(request.change);
      return changed.ok ? ok({ kind: 'DecisionsChanging', decisions: changed.value }) : err(changed.error);
    }
    case 'Agent': {
      const info = service.agent(request.conversation);
      return info.ok ? ok({ kind: 'Agent', agent: info.value }) : err(info.error);
    }
    case 'Layer': {
      const layer = await service.layer(request.conversation);
      return layer.ok ? ok({ kind: 'Layer', layer: layer.value }) : err(layer.error);
    }
    case 'SendTo': {
      const sent = service.sendTo(request.conversation, request.request);
      return sent.ok ? ok({ kind: 'Sent' }) : err(sent.error);
    }
    case 'Cancel': {
      const cancelled = service.cancel(request.conversation);
      return cancelled.ok ? ok({ kind: 'Cancelling' }) : err(cancelled.error);
    }
    case 'SignalSource':
      return ok({ kind: 'SignalSource', source: service.signalSource() });
    case 'Terminal': {
      const answered = await service.terminal(request.request);
      return answered.ok ? ok({ kind: 'Terminal', answer: answered.value }) : err(answered.error);
    }
  }
}
