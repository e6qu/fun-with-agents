// The client protocol (21.4) over a session's socket on the Cloudflare host:
// the page's side. The calls and answers are the browser host's page's
// (`PortApi`), carried one per message after `Hello` with the token, as the
// agent object serves them (`agent/client-socket.ts`).
//
// The socket is opened at the session's own address with its ticket, the
// HMAC of the session's name keyed with the token, signed here; the token
// itself is never in the address. A page cannot see why a socket did not
// open, so it asks the same address over HTTP: the Worker answers 401 when
// the ticket, and so the token, is not the session's.
//
// A lost connection is opened again by the next call: the calls waiting on
// it are told it was lost, and the views follow again from the last event
// they hold (A4).

import { client, parseJson } from '@fwa/codec';
import { none } from '@fwa/core';
import type { Result } from '@fwa/core';
import { PortApi } from '@fwa/host-browser/client-port';
import type { ClientCall, ClientReply } from '@fwa/host-browser/messages';
import { withinLimit } from '@fwa/ui-web/api';
import type { SessionApi } from '@fwa/ui-web/start';
import { MAX_SOCKET_MESSAGE_BYTES, socketCall, socketHello, socketReply } from '../agent/socket-messages.ts';

/** What the page says when the Worker refused the ticket the token made. */
const REFUSED = 'the server refused that token';

async function ticket(token: string, name: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return client.encodeSessionTicket(new Uint8Array(await crypto.subtle.sign('HMAC', key, client.sessionTicketMessage(name))));
}

/** Whether the Worker refuses `path` for its ticket, asked over HTTP: 401 is a ticket that is not the session's. */
async function ticketRefused(path: string): Promise<boolean> {
  const answer = await fetch(path, { cache: 'no-store', credentials: 'omit' });
  await answer.body?.cancel();
  return answer.status === 401;
}

/** Where what arrives on a session's socket goes: each answer, and the end of a connection with what was waiting on it. */
interface Receiver {
  readonly deliver: (id: number, reply: ClientReply) => void;
  readonly lost: (detail: string) => void;
}

/** The socket of one session, opened when a call needs it. */
class SessionSocket {
  private readonly name: string;
  private token: string;
  private readonly refused: (detail: string) => void;
  private receiver: Receiver | undefined;
  /** The connection being opened, or open: forgotten when it ends, so that the next call opens another. */
  private connection: Promise<WebSocket> | undefined;
  /** The socket that is open now, if one is. */
  private open: WebSocket | undefined;

  constructor(name: string, token: string, refused: (detail: string) => void) {
    this.name = name;
    this.token = token;
    this.refused = refused;
  }

  receiveWith(receiver: Receiver): void {
    this.receiver = receiver;
  }

  useToken(token: string): void {
    this.token = token;
  }

  post(id: number, call: ClientCall): void {
    const text = socketCall.encode({ id, call });
    // Credit and the end of a follow are about the connection the follow is on: with that one gone, so is the follow.
    if (call.kind === 'Credit' || call.kind === 'Unfollow') {
      this.open?.send(text);
      return;
    }
    this.connected().then(
      (socket) => socket.send(text),
      // Every call waiting on the connection was told why it failed.
      () => undefined,
    );
  }

  private connected(): Promise<WebSocket> {
    if (this.connection === undefined) {
      const ended = (): void => {
        if (this.connection === opening) this.connection = undefined;
      };
      const opening = this.connect(ended);
      this.connection = opening;
    }
    return this.connection;
  }

  private async connect(ended: () => void): Promise<WebSocket> {
    const token = this.token;
    let path: string;
    try {
      path = client.sessionConnectPath(this.name, await ticket(token, this.name));
    } catch (cause) {
      ended();
      const detail = `the ticket could not be made: ${cause instanceof Error ? cause.message : String(cause)}`;
      this.receiver?.lost(detail);
      throw new Error(detail);
    }
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${path}`);
      let opened = false;
      socket.addEventListener('open', () => {
        opened = true;
        this.open = socket;
        // The calls sent behind it wait, at the agent object, until it has been checked.
        socket.send(socketHello.encode({ kind: 'Hello', token }));
        resolve(socket);
      });
      socket.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') {
          socket.close(1003, 'the client protocol has no binary messages');
          return;
        }
        const parsed = parseJson(socketReply, event.data);
        if (!parsed.ok) {
          socket.close(1008, 'a reply does not parse');
          return;
        }
        this.receiver?.deliver(parsed.value.id, parsed.value.reply);
      });
      socket.addEventListener('close', (event) => {
        ended();
        if (this.open === socket) this.open = undefined;
        const detail = event.reason === '' ? `the connection closed (${event.code})` : `the connection closed: ${event.reason}`;
        if (opened) {
          this.receiver?.lost(detail);
          return;
        }
        reject(new Error(detail));
        // Refused before it opened: whether for the token is asked of the Worker, since the page is not told. The
        // refusal is said before the calls waiting are told: they then end as the page's start expects.
        ticketRefused(path).then(
          (refused) => {
            if (refused) this.refused(REFUSED);
            this.receiver?.lost(refused ? REFUSED : detail);
          },
          () => this.receiver?.lost(detail),
        );
      });
    });
  }
}

/** A session's api over its socket, for the life of the page. */
export class SocketApi extends PortApi implements SessionApi {
  private readonly socket: SessionSocket;

  /** `refused` is told each time the Worker refuses the token. */
  constructor(name: string, token: string, refused: (detail: string) => void) {
    const socket = new SessionSocket(name, token, refused);
    super((id, call) => socket.post(id, call));
    this.socket = socket;
    socket.receiveWith({ deliver: (id, reply) => this.deliver(id, reply), lost: (detail) => this.lost(detail) });
  }

  readonly useToken = (token: string): void => this.socket.useToken(token);

  /** A message with its images is one socket message, which the platform takes up to its limit. */
  override readonly fits = (text: string, images: readonly Uint8Array[]): Result<null, string> =>
    withinLimit(
      socketCall.encode({ id: 0, call: { kind: 'Send', body: client.sendRequest.encode({ text, images, priority: 'Next', trace: none }) } }),
      MAX_SOCKET_MESSAGE_BYTES,
      "a session's socket",
    );
}
