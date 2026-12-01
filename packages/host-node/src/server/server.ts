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
import type { ChannelCarrier, ChannelClose, ChannelEnd } from '@fwa/runtime';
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
  readonly diagnostics: (line: string) => void;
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
  /** Answers every request. A rejection is a 500 and a line of diagnostics. */
  readonly handler: (request: Request) => Promise<Response>;
  readonly diagnostics: (line: string) => void;
}

/** An HTTP server whose every request goes to `handler`. */
function handlerServer(options: HttpServerOptions): Server {
  return createServer((incoming, outgoing) => {
    const abort = new AbortController();
    outgoing.once('close', () => abort.abort());
    const request = toRequest(incoming, incoming.headers.host ?? `${options.host}:${options.port}`, abort.signal);
    if (!request.ok) {
      outgoing.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      outgoing.end(`${request.error}\n`);
      return;
    }
    options
      .handler(request.value)
      .then((response) => send(response, outgoing))
      .catch((cause: unknown) => {
        options.diagnostics(`! ${incoming.method ?? 'GET'} ${incoming.url ?? '/'} failed: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}\n`);
        if (!outgoing.headersSent) outgoing.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        outgoing.end();
        outgoing.destroy();
      });
  });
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
  return listen(handlerServer(options), options, () => undefined);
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
    diagnostics: options.diagnostics,
    handler: async (request) => {
      const path = new URL(request.url).pathname;
      if (path.startsWith(CLIENT_API_PREFIX)) return options.api(request);
      const asset = options.assets.get(path);
      if (asset === undefined) return new Response(`there is nothing at ${path}\n`, { status: 404, headers: plain });
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(`${path} is read with GET\n`, { status: 405, headers: plain });
      return assetResponse(asset, request.method);
    },
  };
  const server = handlerServer(http);
  // An upgraded socket has left the HTTP server's hands: closing the server does not end it.
  const upgraded = new Map<Socket, (code: number, reason: string) => void>();
  server.on('upgrade', (incoming: IncomingMessage, socket: Socket, head: Buffer) => {
    const url = requestUrl(incoming.url ?? '/', 'upgrade');
    if (!url.ok) {
      const body = `${url.error}\n`;
      socket.end(`HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      return;
    }
    const path = url.value.pathname;
    if (path !== CLIENT_CHANNEL_PATH) {
      socket.end(`HTTP/1.1 404 Not Found\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nthere is no WebSocket at ${path}\n`);
      return;
    }
    acceptWebSocket(incoming, socket, head, {
      maxMessageBytes: MAX_CHANNEL_MESSAGE_BYTES,
      open: (connection) => {
        upgraded.set(socket, connection.close);
        const end = options.channel({ send: connection.send, close: (close) => connection.close(closeCode(close), close.reason) });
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
