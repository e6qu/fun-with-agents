// The HTTP server of the Node and Deno host (design 21.4, A2, A4): the client
// protocol under its versioned prefix, over HTTP and over a WebSocket, and the
// web client's files under everything else. It adapts node:http to the
// standard Request and Response the protocol handler is written against.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import { CLIENT_API_PREFIX, CLIENT_CHANNEL_PATH, MAX_CHANNEL_MESSAGE_BYTES } from '@fwa/runtime';
import type { ChannelCarrier, ChannelClose, ChannelEnd, Observer } from '@fwa/runtime';
import { acceptWebSocket } from '../websocket/websocket.ts';
import { CLOSE_GOING_AWAY, CLOSE_POLICY_VIOLATION, CLOSE_SERVER_ERROR, CLOSE_TRY_AGAIN_LATER } from '../websocket/pure/frames.ts';

/** One file of the web client, ready to send. */
export interface Asset {
  readonly contentType: string;
  readonly body: Uint8Array;
  /** Extra response headers, such as the page's content security policy. */
  readonly headers: readonly (readonly [string, string])[];
}

export interface ServerOptions {
  readonly host: string;
  /** 0 asks the system for a free port. */
  readonly port: number;
  readonly api: (request: Request) => Promise<Response>;
  /** The client protocol over a WebSocket at `CLIENT_CHANNEL_PATH`: called once for each connection. */
  readonly channel: (carrier: ChannelCarrier) => ChannelEnd;
  /** The web client's files, by URL path. */
  readonly assets: ReadonlyMap<string, Asset>;
  /** Where a request that failed, and a connection refused, is logged. */
  readonly log: Observer;
  /** How many connections the server holds open at once (`server.maxConnections`, C1.2). */
  readonly maxConnections: number;
  /** A home of many sessions (design 32.6): each session's page, protocol and WebSocket under `/sessions/<name>/`. */
  readonly sessions?: SessionRoutes;
}

/** How a server of many sessions reaches each one, by name. */
export interface SessionRoutes {
  /** A request to the session's protocol, its URL without `/sessions/<name>`. */
  readonly api: (name: string, request: Request) => Promise<Response>;
  /** The session's WebSocket: called once for each connection. */
  readonly channel: (name: string, carrier: ChannelCarrier) => ChannelEnd;
}

/** A session's place on a server of many: its name, and the rest of the path, if any. */
const SESSION_PATH = /^\/sessions\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})(\/.*)?$/;

/** The same request at `path`: what a session's handler is given, which knows its own paths and nothing of where it is mounted. */
function moved(request: Request, path: string): Request {
  const url = new URL(request.url);
  url.pathname = path;
  if (request.body === null) return new Request(url, { method: request.method, headers: request.headers, signal: request.signal });
  return new Request(url, { method: request.method, headers: request.headers, body: request.body, duplex: 'half', signal: request.signal });
}

export interface RunningServer {
  readonly host: string;
  readonly port: number;
  /** Stops accepting requests and ends every open one. */
  readonly close: () => Promise<void>;
}

/**
 * The request's URL, or why none can be made. node:http passes on targets and
 * Host headers (`//[`, `a b`) that `URL` refuses, from anyone who reaches the
 * port: thrown inside its listener, that would end the process.
 */
function requestUrl(target: string, authority: string): Result<URL, string> {
  try {
    return ok(new URL(target, `http://${authority}`));
  } catch {
    return err(`the target ${JSON.stringify(target)} with the host ${JSON.stringify(authority)} is not a URL`);
  }
}

/** The standard Request for an incoming one, or why there is none: `Request` also refuses some methods node:http lets through, such as TRACE. */
function toRequest(incoming: IncomingMessage, authority: string, abort: AbortSignal): Result<Request, string> {
  const url = requestUrl(incoming.url ?? '/', authority);
  if (!url.ok) return url;
  const method = incoming.method ?? 'GET';
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (value === undefined) continue;
      for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
    }
    if (method === 'GET' || method === 'HEAD') return ok(new Request(url.value, { method, headers, signal: abort }));
    return ok(new Request(url.value, { method, headers, body: Readable.toWeb(incoming), duplex: 'half', signal: abort }));
  } catch (cause) {
    return err(`a ${method} request cannot be served: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

async function send(response: Response, outgoing: ServerResponse): Promise<void> {
  // A session can take time to open. If the client left before its
  // response was ready, the close event has already fired.
  if (outgoing.destroyed) {
    await response.body?.cancel();
    return;
  }
  const headers: { [name: string]: string } = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  outgoing.writeHead(response.status, headers);
  if (response.body === null) {
    outgoing.end();
    return;
  }
  const reader = response.body.getReader();
  outgoing.once('close', () => {
    // The client went away: tell the source, which ends the follow.
    void reader.cancel().catch(() => undefined);
  });
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (outgoing.destroyed) return;
    if (!outgoing.write(chunk.value)) {
      await new Promise<void>((resolve) => {
        const resume = (): void => {
          outgoing.off('drain', resume);
          outgoing.off('close', resume);
          resolve();
        };
        outgoing.once('drain', resume);
        outgoing.once('close', resume);
      });
    }
  }
  outgoing.end();
}

function assetResponse(asset: Asset, method: string): Response {
  return new Response(method === 'HEAD' ? null : new Uint8Array(asset.body), {
    status: 200,
    headers: {
      'content-type': asset.contentType,
      'content-length': String(asset.body.length),
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...Object.fromEntries(asset.headers),
    },
  });
}

export interface HttpServerOptions {
  readonly host: string;
  /** 0 asks the system for a free port. */
  readonly port: number;
  /** Answers every request. A rejection is a 500 and an error in the log. */
  readonly handler: (request: Request) => Promise<Response>;
  readonly log: Observer;
  /**
   * How many connections the server holds open at once (`server.maxConnections`, C1.2): idle ones kept
   * for reuse, WebSockets and followed streams included. One more is answered 503 and closed.
   */
  readonly maxConnections: number;
}

/** The idle time the server advertises on each response (`Keep-Alive: timeout=5`), in seconds. */
export const KEEP_ALIVE_ADVERTISED_S = 5;

/**
 * How long past the idle time it advertises the server keeps an idle
 * connection open. A client lets a connection go a little before the
 * advertised time (undici two seconds before); on a loaded machine its timer
 * can fire late, and a request it sends as the server closes the connection
 * fails with ECONNRESET. Kept open this much longer, the connection is still
 * there when the client's late request arrives.
 */
export const KEEP_ALIVE_GRACE_MS = 30_000;

/**
 * How long a refused connection is kept for its client to read the refusal, at most. A fixed part of the
 * refusal, not a setting: a client that keeps its side open does not keep the socket.
 */
const REFUSED_LINGER_MS = 1000;

/** The counter of connections refused past `maxConnections`. */
export const CONNECTIONS_REFUSED = 'fwa.server.connections.refused';

/** An HTTP server and whether a socket of it is one it refused, whose requests are not served. */
interface LimitedServer {
  readonly server: Server;
  readonly refused: (socket: Socket) => boolean;
}

/**
 * Holds at most `maxConnections` open (C1.2). Without a limit, anyone who
 * reaches the port can open connections until the process runs out of file
 * descriptors or memory, and nothing else is served. One more is answered 503
 * and closed before anything it sends is read; the first refusal after the
 * server was under its limit is a warning, and every refusal is counted.
 */
function limitConnections(server: Server, options: HttpServerOptions): (socket: Socket) => boolean {
  if (!Number.isSafeInteger(options.maxConnections) || options.maxConnections < 1) throw new Error(`maxConnections must be a positive whole number, not ${options.maxConnections}`);
  const body = `this server holds ${options.maxConnections} connections at once, and all are open; try again later\n`;
  const refusal = `HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
  const refused = new WeakSet<Socket>();
  let open = 0;
  let refusing = false;
  server.on('connection', (socket: Socket) => {
    if (open < options.maxConnections) {
      open += 1;
      socket.once('close', () => {
        open -= 1;
        refusing = false;
      });
      return;
    }
    // node:http has taken the socket already and will parse what it sends: its requests are not served (`refused`).
    refused.add(socket);
    socket.on('error', () => socket.destroy());
    socket.end(refusal);
    setTimeout(() => socket.destroy(), REFUSED_LINGER_MS).unref();
    options.log.count(CONNECTIONS_REFUSED, '{connection}', 1);
    if (!refusing) options.log.warn(`a connection was refused: ${open} are open, as many as server.maxConnections allows; more are refused until one closes`, [['fwa.server.connections.max', options.maxConnections]]);
    refusing = true;
  });
  return (socket) => refused.has(socket);
}

/** An HTTP server whose every request goes to `handler`. */
function handlerServer(options: HttpServerOptions): LimitedServer {
  const server = createServer((incoming, outgoing) => {
    if (refused(incoming.socket)) return;
    const abort = new AbortController();
    outgoing.once('close', () => abort.abort());
    const request = toRequest(incoming, incoming.headers.host ?? `${options.host}:${options.port}`, abort.signal);
    if (!request.ok) {
      outgoing.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      outgoing.end(`${request.error}\n`);
      return;
    }
    // The server holds an idle connection for `keepAliveTimeout`, and would advertise that same time; each
    // response states the shorter one itself, so the client lets go well before the server does. Node's
    // `keepAliveTimeoutBuffer` would do this, but Deno's `node:http` ignores it and closes at the advertised time.
    outgoing.setHeader('keep-alive', `timeout=${KEEP_ALIVE_ADVERTISED_S}`);
    options
      .handler(request.value)
      .then((response) => send(response, outgoing))
      .catch((cause: unknown) => {
        options.log.error(`${incoming.method ?? 'GET'} ${incoming.url ?? '/'} failed: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);
        if (!outgoing.headersSent) outgoing.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        outgoing.end();
        outgoing.destroy();
      });
  });
  server.keepAliveTimeout = KEEP_ALIVE_ADVERTISED_S * 1000 + KEEP_ALIVE_GRACE_MS;
  const refused = limitConnections(server, options);
  return { server, refused };
}

/** Listens, and gives the running server. `beforeClose` ends what `closeAllConnections` does not reach. */
function listen(server: Server, options: HttpServerOptions, beforeClose: () => void): Promise<RunningServer> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('the server has no network address'));
        return;
      }
      resolve({
        host: options.host,
        port: address.port,
        close: () =>
          new Promise<void>((closed, failed) => {
            server.close((error) => (error === undefined ? closed() : failed(error)));
            beforeClose();
            server.closeAllConnections();
          }),
      });
    });
  });
}

/** One HTTP server that hands every request to `handler`: the session's server, the relay and the browser host's two origins are each one. */
export function startHttpServer(options: HttpServerOptions): Promise<RunningServer> {
  return listen(handlerServer(options).server, options, () => undefined);
}

function closeCode(close: ChannelClose): number {
  switch (close.kind) {
    case 'PolicyViolation':
      return CLOSE_POLICY_VIOLATION;
    case 'ServerError':
      return CLOSE_SERVER_ERROR;
    case 'TryAgainLater':
      return CLOSE_TRY_AGAIN_LATER;
  }
}

export function startServer(options: ServerOptions): Promise<RunningServer> {
  const plain = { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' };
  const http: HttpServerOptions = {
    host: options.host,
    port: options.port,
    log: options.log,
    maxConnections: options.maxConnections,
    handler: async (request) => {
      const path = new URL(request.url).pathname;
      if (path.startsWith(CLIENT_API_PREFIX)) return options.api(request);
      const session = options.sessions === undefined ? null : SESSION_PATH.exec(path);
      if (options.sessions !== undefined && session !== null) {
        const name = session[1] ?? '';
        const rest = session[2];
        // The page's addresses are relative to the session's: without the last "/", they would be the home's.
        if (rest === undefined) return new Response(null, { status: 308, headers: { location: `/sessions/${name}/` } });
        if (rest.startsWith(CLIENT_API_PREFIX)) return options.sessions.api(name, moved(request, rest));
        const page = rest === '/' || rest === '/index.html' ? options.assets.get('/') : undefined;
        if (page === undefined) return new Response(`there is nothing at ${path}\n`, { status: 404, headers: plain });
        if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(`${path} is read with GET\n`, { status: 405, headers: plain });
        return assetResponse(page, request.method);
      }
      const asset = options.assets.get(path);
      if (asset === undefined) return new Response(`there is nothing at ${path}\n`, { status: 404, headers: plain });
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(`${path} is read with GET\n`, { status: 405, headers: plain });
      return assetResponse(asset, request.method);
    },
  };
  const { server, refused } = handlerServer(http);
  // An upgraded socket has left the HTTP server's hands: closing the server does not end it.
  const upgraded = new Map<Socket, (code: number, reason: string) => void>();
  server.on('upgrade', (incoming: IncomingMessage, socket: Socket, head: Buffer) => {
    // Answered 503 already.
    if (refused(socket)) return;
    // node:http takes its own error listener off an upgraded socket. Without one, a client that resets the
    // connection while it is answered (a refusal included) raises an error nobody handles, which ends the process.
    socket.on('error', () => socket.destroy());
    const url = requestUrl(incoming.url ?? '/', 'upgrade');
    if (!url.ok) {
      const body = `${url.error}\n`;
      socket.end(`HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      return;
    }
    const path = url.value.pathname;
    const session = options.sessions === undefined ? null : SESSION_PATH.exec(path);
    const sessions = options.sessions;
    const route: ((carrier: ChannelCarrier) => ChannelEnd) | undefined =
      path === CLIENT_CHANNEL_PATH
        ? options.channel
        : sessions !== undefined && session !== null && session[2] === CLIENT_CHANNEL_PATH
          ? (carrier) => sessions.channel(session[1] ?? '', carrier)
          : undefined;
    if (route === undefined) {
      socket.end(`HTTP/1.1 404 Not Found\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nthere is no WebSocket at ${path}\n`);
      return;
    }
    acceptWebSocket(incoming, socket, head, {
      maxMessageBytes: MAX_CHANNEL_MESSAGE_BYTES,
      open: (connection) => {
        upgraded.set(socket, connection.close);
        const end = route({ send: connection.send, close: (close) => connection.close(closeCode(close), close.reason) });
        return {
          message: end.receive,
          ended: () => {
            upgraded.delete(socket);
            end.closed();
          },
        };
      },
    });
  });
  return listen(server, http, () => {
    for (const [socket, close] of upgraded) {
      close(CLOSE_GOING_AWAY, 'the server is stopping');
      socket.destroy();
    }
  });
}
