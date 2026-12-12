// A WebSocket server connection (RFC 6455) over a socket node:http handed
// over on upgrade, on Node and on Deno. The handshake and the socket are here;
// the framing rules are pure functions in `pure/frames.ts`.
//
// Nothing is sent unasked: the server sends no pings and closes no idle
// connection, and the socket has no timeout of its own. A ping from the client
// is answered. A connection that something in between drops is noticed by the
// client, which connects again and follows from its last event (A4); a peer
// that vanished is found by TCP keep-alive.

import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { CLOSE_NORMAL, INITIAL_READ_STATE, closeFrame, pongFrame, readFrames, textFrame } from './pure/frames.ts';
import type { ReadState } from './pure/frames.ts';
import { ByteInbox } from './pure/inbox.ts';

const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** How long the server waits for the client to answer its close frame before it drops the connection. */
const CLOSE_WAIT_MS = 5000;

/** How long a connection is idle before TCP starts checking that the peer is still there. */
const TCP_KEEPALIVE_MS = 60_000;

/**
 * While the server holds more than this for a client, unsent, a ping is not
 * answered (RFC 6455, 5.5.3 lets a pong answer only the latest ping). A client
 * that sends pings and reads nothing would otherwise make the server hold
 * every answer, before it has presented the token as well as after.
 */
const PONG_BACKLOG_BYTES = 64 * 1024;

/** One open connection, as the code that serves it holds it. */
export interface WebSocketConnection {
  /** Sends one text message. Resolves once the socket has room for more, or at once after the connection ends. */
  readonly send: (text: string) => Promise<void>;
  /** Starts the closing handshake with this code and reason. */
  readonly close: (code: number, reason: string) => void;
}

/** What the connection tells the code that serves it. */
export interface WebSocketHandlers {
  readonly message: (text: string) => void;
  /** The connection has ended, however that came about. Called once. */
  readonly ended: () => void;
}

export interface WebSocketOptions {
  /** The largest message read, counted across its fragments. A larger one ends the connection. */
  readonly maxMessageBytes: number;
  /** Called once the handshake is answered. */
  readonly open: (connection: WebSocketConnection) => WebSocketHandlers;
}

function refuseUpgrade(socket: Socket, status: string, detail: string): void {
  const body = `${detail}\n`;
  socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

function header(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(',') : (value ?? '');
}

/** Whether a comma-separated header names `token`, in any letter case. */
function names(value: string, token: string): boolean {
  return value.split(',').some((part) => part.trim().toLowerCase() === token);
}

/** Whether `origin` names the server addressed as `host`, over plain HTTP or HTTPS (behind a terminating proxy). */
function sameOrigin(origin: string, host: string): boolean {
  if (host === '') return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

/**
 * Answers an upgrade request, or refuses it with an HTTP status. Neither a
 * subprotocol nor an extension is agreed: the token travels in the first
 * message, and compression is not offered.
 */
export function acceptWebSocket(request: IncomingMessage, socket: Socket, head: Uint8Array, options: WebSocketOptions): void {
  // An upgraded socket has no error listener of node:http's: one added only once the handshake is answered would
  // leave a refusal's write to a client that reset the connection raising an error nobody handles.
  socket.on('error', () => socket.destroy());
  const key = header(request, 'sec-websocket-key');
  if (request.method !== 'GET' || !names(header(request, 'upgrade'), 'websocket') || !names(header(request, 'connection'), 'upgrade')) {
    refuseUpgrade(socket, '400 Bad Request', 'this address takes a WebSocket upgrade: GET with "Upgrade: websocket" and "Connection: Upgrade"');
    return;
  }
  if (header(request, 'sec-websocket-version') !== '13') {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    return;
  }
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key)) {
    refuseUpgrade(socket, '400 Bad Request', 'Sec-WebSocket-Key must be 16 bytes in base64');
    return;
  }
  // A WebSocket is not covered by CORS: a page on any site may open one. The token
  // in the first message is the control; refusing a page from another origin as
  // well means such a page never reaches a socket that reads messages at all.
  // A client that is not a browser sends no Origin.
  const origin = header(request, 'origin');
  if (origin !== '' && !sameOrigin(origin, header(request, 'host'))) {
    refuseUpgrade(socket, '403 Forbidden', 'a WebSocket is accepted only from a page of this server\'s own origin');
    return;
  }
  const accept = createHash('sha1').update(`${key}${ACCEPT_GUID}`).digest('base64');
  socket.setTimeout(0);
  socket.setNoDelay(true);
  socket.setKeepAlive(true, TCP_KEEPALIVE_MS);
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);

  const inbox = new ByteInbox();
  let state: ReadState = INITIAL_READ_STATE;
  // Set once a close frame has been sent: nothing more is sent after it.
  let closing = false;
  let ended = false;
  const waiting = new Set<() => void>();

  const finish = (): void => {
    if (ended) return;
    ended = true;
    for (const resume of [...waiting]) resume();
    waiting.clear();
    handlers.ended();
  };

  const write = (bytes: Uint8Array): boolean => (socket.destroyed ? true : socket.write(bytes));

  const closeWith = (code: number, reason: string): void => {
    if (closing || socket.destroyed) return;
    closing = true;
    write(closeFrame(code, reason));
    socket.end();
    // A client that never answers the close frame is not waited for.
    setTimeout(() => socket.destroy(), CLOSE_WAIT_MS).unref();
  };

  const connection: WebSocketConnection = {
    send: (text) => {
      if (closing || ended || socket.destroyed) return Promise.resolve();
      if (write(textFrame(text))) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const resume = (): void => {
          waiting.delete(resume);
          socket.off('drain', resume);
          resolve();
        };
        waiting.add(resume);
        socket.once('drain', resume);
      });
    },
    close: closeWith,
  };
  const handlers = options.open(connection);

  const feed = (chunk: Uint8Array): void => {
    if (closing) return;
    const progress = readFrames(inbox.append(chunk), state, options.maxMessageBytes);
    state = progress.state;
    inbox.consume(progress.consumed);
    for (const incoming of progress.incoming) {
      if (closing) return;
      switch (incoming.kind) {
        case 'Message':
          handlers.message(incoming.text);
          break;
        case 'Ping':
          if (socket.writableLength <= PONG_BACKLOG_BYTES) write(pongFrame(incoming.payload));
          break;
        case 'Pong':
          break;
        case 'Close':
          // The client began the closing handshake: answer it with its own code, and end.
          closeWith(incoming.code.kind === 'Some' ? incoming.code.value : CLOSE_NORMAL, '');
          return;
        case 'Fail':
          closeWith(incoming.code, incoming.reason);
          return;
      }
    }
  };

  socket.on('data', (chunk: Buffer) => feed(chunk));
  socket.on('close', finish);
  // node:http keeps a socket open after its client ends its side. A client that ends it without the closing handshake
  // has gone, and the socket goes too: left half open, it would hold one of the server's connections for ever (C1.2).
  socket.on('end', () => socket.destroy());
  if (head.length > 0) feed(head);
}
