// The web client's side of the client protocol over a WebSocket (design
// 21.4): one connection carries every call and every followed conversation.
// The token is the first message, never in the address. The messages are
// parsed by the same codecs the server encodes with.
//
// A lost connection is opened again by the next call: a follow that was on it
// ends as lost, and the views follow again from the last event they hold
// (A4). Nothing is sent to keep a connection open.

import { none } from '@fwa/core';
import type { ActorId, DirectoryState, Priority, Result } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { ApiError, withinLimit } from './api.ts';
import type { ClientApi, FollowEnd } from './api.ts';

type Delivery = { readonly kind: 'Reply'; readonly reply: client.ChannelReply } | { readonly kind: 'Lost'; readonly detail: string };

interface Connection {
  readonly socket: WebSocket;
  readonly info: client.SessionInfo;
  readonly handlers: Map<number, (delivery: Delivery) => void>;
}

type Answer<K extends client.ChannelAnswer['kind']> = Extract<client.ChannelAnswer, { readonly kind: K }>;

export class ChannelApi implements ClientApi {
  private readonly url: string;
  private token: string;
  private readonly refused: (detail: string) => void;
  private connection: Promise<Connection> | undefined;
  private nextId = 1;

  /**
   * `url` is the server's WebSocket address, `ws:` or `wss:`. `refused` is
   * told each time the server refuses the token, at the first call or later,
   * for example after it was started again with another token.
   */
  constructor(url: string, token: string, refused: (detail: string) => void) {
    this.url = url;
    this.token = token;
    this.refused = refused;
  }

  /** The token the next connection presents. A connection that is open keeps the one it presented. */
  useToken(token: string): void {
    this.token = token;
  }

  private connected(): Promise<Connection> {
    if (this.connection === undefined) {
      // A connection that closed, or failed to open, is not kept: the next call opens another.
      const forget = (): void => {
        if (this.connection === opening) this.connection = undefined;
      };
      const opening = this.open(forget);
      this.connection = opening;
      opening.catch(forget);
    }
    return this.connection;
  }

  private open(closed: () => void): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      const handlers = new Map<number, (delivery: Delivery) => void>();
      let welcomed: Connection | undefined;
      const lose = (detail: string): void => {
        const waiting = [...handlers.values()];
        handlers.clear();
        for (const handler of waiting) handler({ kind: 'Lost', detail });
      };
      socket.addEventListener('open', () => socket.send(client.channelCall.encode({ kind: 'Hello', token: this.token })));
      socket.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') {
          socket.close(1003, 'the client protocol has no binary messages');
          return;
        }
        const parsed = parseJson(client.channelReply, event.data);
        if (!parsed.ok) {
          socket.close(1008, 'a reply does not parse');
          reject(new ApiError('Protocol', `a reply does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`));
          return;
        }
        const reply = parsed.value;
        if (welcomed === undefined) {
          if (reply.kind === 'Welcome') {
            if (reply.info.protocol !== client.CLIENT_PROTOCOL_VERSION) {
              socket.close(1000, 'another protocol version');
              reject(new ApiError('Protocol', `the server speaks client protocol ${reply.info.protocol} and this page speaks ${client.CLIENT_PROTOCOL_VERSION}; reload the page`));
              return;
            }
            welcomed = { socket, info: reply.info, handlers };
            resolve(welcomed);
          } else if (reply.kind === 'Refused') {
            if (reply.error.kind === 'Unauthorized') this.refused(reply.error.detail);
            reject(new ApiError(reply.error.kind, reply.error.detail));
          }
          return;
        }
        if (reply.kind === 'Welcome') return;
        handlers.get(reply.id)?.({ kind: 'Reply', reply });
      });
      socket.addEventListener('close', (event) => {
        const detail = event.reason === '' ? `the connection closed (${event.code})` : `the connection closed: ${event.reason}`;
        closed();
        if (welcomed === undefined) reject(new Error(detail));
        lose(detail);
      });
    });
  }

  private async ask<K extends client.ChannelAnswer['kind']>(kind: K, make: (id: number) => client.ChannelCall): Promise<Answer<K>> {
    const connection = await this.connected();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      connection.handlers.set(id, (delivery) => {
        connection.handlers.delete(id);
        if (delivery.kind === 'Lost') {
          reject(new Error(delivery.detail));
          return;
        }
        const reply = delivery.reply;
        if (reply.kind === 'Refused') reject(new ApiError(reply.error.kind, reply.error.detail));
        else if (reply.kind === 'Answer' && reply.answer.kind === kind) resolve(narrow(reply.answer, kind));
        else reject(new ApiError('Protocol', `the server answered a ${kind} call with ${reply.kind === 'Answer' ? reply.answer.kind : reply.kind}`));
      });
      connection.socket.send(client.channelCall.encode(make(id)));
    });
  }

  readonly session = async (): Promise<client.SessionInfo> => (await this.ask('Session', (id) => ({ kind: 'Session', id }))).info;

  readonly graph = async (): Promise<DirectoryState> => (await this.ask('Graph', (id) => ({ kind: 'Graph', id }))).graph;

  readonly page = async (conversation: ActorId, from: number, limit: number): Promise<client.EventPage> =>
    (await this.ask('Page', (id) => ({ kind: 'Page', id, conversation, from, limit }))).page;

  /** The call as the channel carries it, with the largest id a page reaches, so that the size is never under what is sent. */
  readonly fits = (text: string, images: readonly Uint8Array[]): Result<null, string> =>
    withinLimit(client.channelCall.encode({ kind: 'Send', id: Number.MAX_SAFE_INTEGER, request: { text, images, priority: 'Interrupt', trace: none } }), client.MAX_CHANNEL_MESSAGE_BYTES, 'the connection to the server');

  readonly send = async (text: string, images: readonly Uint8Array[], priority: Priority): Promise<void> => {
    // A larger message would close the connection: it is refused here, with the reason.
    const fits = this.fits(text, images);
    if (!fits.ok) throw new ApiError('BadRequest', fits.error);
    await this.ask('Sent', (id) => ({ kind: 'Send', id, request: { text, images, priority, trace: none } }));
  };

  readonly stop = async (): Promise<void> => {
    await this.ask('Stopping', (id) => ({ kind: 'Stop', id }));
  };

  readonly commands = async (): Promise<client.CommandList> => (await this.ask('Commands', (id) => ({ kind: 'Commands', id }))).list;

  readonly command = async (line: string, priority: Priority): Promise<client.CommandSent> =>
    (await this.ask('CommandSent', (id) => ({ kind: 'Command', id, request: { line, priority, trace: none } }))).sent;

  readonly files = async (conversation: ActorId, path: string): Promise<client.WorkspaceListing> =>
    (await this.ask('Files', (id) => ({ kind: 'Files', id, conversation, path }))).listing;

  readonly file = async (conversation: ActorId, path: string, offset: number, length: number): Promise<client.FilePiece> =>
    (await this.ask('File', (id) => ({ kind: 'File', id, conversation, path, offset, length }))).piece;

  readonly agent = async (conversation: ActorId): Promise<client.AgentInfo> => (await this.ask('Agent', (id) => ({ kind: 'Agent', id, conversation }))).agent;

  readonly layer = async (conversation: ActorId): Promise<client.LayerDiff> => (await this.ask('Layer', (id) => ({ kind: 'Layer', id, conversation }))).layer;

  readonly sendTo = async (conversation: ActorId, text: string, priority: Priority): Promise<void> => {
    await this.ask('Sent', (id) => ({ kind: 'SendTo', id, conversation, request: { text, images: [], priority, trace: none } }));
  };

  readonly cancel = async (conversation: ActorId): Promise<void> => {
    await this.ask('Cancelling', (id) => ({ kind: 'Cancel', id, conversation }));
  };

  readonly turns = async (): Promise<client.TurnList> => (await this.ask('Turns', (id) => ({ kind: 'Turns', id }))).list;

  readonly turnDiff = async (turn: number): Promise<client.TurnDiff> => (await this.ask('TurnDiff', (id) => ({ kind: 'TurnDiff', id, turn }))).diff;

  readonly rewind = async (turn: number): Promise<number> => (await this.ask('Rewound', (id) => ({ kind: 'Rewind', id, turn }))).turn;

  readonly signals = async (query: client.SignalQuery): Promise<client.SignalList> => (await this.ask('Signals', (id) => ({ kind: 'Signals', id, query }))).list;

  readonly signalSource = async (): Promise<client.SignalSource> => (await this.ask('SignalSource', (id) => ({ kind: 'SignalSource', id }))).source;

  readonly decisions = async (): Promise<client.DecisionsView> => (await this.ask('Decisions', (id) => ({ kind: 'Decisions', id }))).decisions;

  readonly changeDecisions = async (change: client.DecisionChange): Promise<client.DecisionsView> =>
    (await this.ask('DecisionsChanging', (id) => ({ kind: 'ChangeDecisions', id, change }))).decisions;

  readonly terminal = async (request: client.TerminalRequest): Promise<client.TerminalAnswer> => (await this.ask('Terminal', (id) => ({ kind: 'Terminal', id, request }))).answer;

  readonly follow = async (conversation: ActorId, from: number, onFrame: (frame: client.Frame) => void, signal: AbortSignal): Promise<FollowEnd> => {
    if (signal.aborted) return { kind: 'Aborted' };
    let connection: Connection;
    try {
      connection = await this.connected();
    } catch (cause) {
      if (signal.aborted) return { kind: 'Aborted' };
      if (cause instanceof ApiError) throw cause;
      return { kind: 'Lost', detail: cause instanceof Error ? cause.message : String(cause) };
    }
    // Aborted while the connection opened: an abort listener added now would never be called, so nothing is followed.
    if (signal.aborted) return { kind: 'Aborted' };
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const unfollow = (): void => {
        // The follow's `Ended` comes back and settles it.
        if (connection.socket.readyState === WebSocket.OPEN) connection.socket.send(client.channelCall.encode({ kind: 'Unfollow', id }));
      };
      const finish = (end: () => void): void => {
        connection.handlers.delete(id);
        signal.removeEventListener('abort', unfollow);
        end();
      };
      connection.handlers.set(id, (delivery) => {
        if (delivery.kind === 'Lost') {
          finish(() => resolve(signal.aborted ? { kind: 'Aborted' } : { kind: 'Lost', detail: delivery.detail }));
          return;
        }
        const reply = delivery.reply;
        switch (reply.kind) {
          case 'Answer':
            return;
          case 'Refused':
            finish(() => reject(new ApiError(reply.error.kind, reply.error.detail)));
            return;
          case 'Frame':
            if (!signal.aborted) onFrame(reply.frame);
            return;
          case 'Ended':
            finish(() => resolve(signal.aborted ? { kind: 'Aborted' } : { kind: 'Lost', detail: reply.error.kind === 'Some' ? reply.error.value.detail : 'the server ended the follow' }));
            return;
          case 'Welcome':
            return;
        }
      });
      signal.addEventListener('abort', unfollow, { once: true });
      connection.socket.send(client.channelCall.encode({ kind: 'Follow', id, conversation, from }));
    });
  };
}

/** The answer, as the kind its call asked for. */
function narrow<K extends client.ChannelAnswer['kind']>(answer: client.ChannelAnswer, kind: K): Answer<K> {
  if (!isKind(answer, kind)) throw new ApiError('Protocol', `expected a ${kind} answer, received ${answer.kind}`);
  return answer;
}

function isKind<K extends client.ChannelAnswer['kind']>(answer: client.ChannelAnswer, kind: K): answer is Answer<K> {
  return answer.kind === kind;
}
