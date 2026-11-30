// The HTTP server of the Node host (design 21.4, A2, A4): the client protocol
// under /v1/, and the web client's files under everything else. It adapts
// node:http to the standard Request and Response the protocol handler is
// written against.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { CLIENT_API_PREFIX } from '@fwa/runtime';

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

function toRequest(incoming: IncomingMessage, authority: string, abort: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  const method = incoming.method ?? 'GET';
  const url = new URL(incoming.url ?? '/', `http://${authority}`);
  if (method === 'GET' || method === 'HEAD') return new Request(url, { method, headers, signal: abort });
  return new Request(url, { method, headers, body: Readable.toWeb(incoming), duplex: 'half', signal: abort });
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

function sendAsset(asset: Asset, method: string, outgoing: ServerResponse): void {
  outgoing.writeHead(200, {
    'content-type': asset.contentType,
    'content-length': String(asset.body.length),
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...Object.fromEntries(asset.headers),
  });
  outgoing.end(method === 'HEAD' ? undefined : asset.body);
}

export function startServer(options: ServerOptions): Promise<RunningServer> {
  const open = new Set<AbortController>();
  const server: Server = createServer((incoming, outgoing) => {
    const path = new URL(incoming.url ?? '/', 'http://localhost').pathname;
    const method = incoming.method ?? 'GET';
    if (!path.startsWith(CLIENT_API_PREFIX)) {
      const asset = options.assets.get(path);
      if (asset === undefined || (method !== 'GET' && method !== 'HEAD')) {
        outgoing.writeHead(asset === undefined ? 404 : 405, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' });
        outgoing.end(asset === undefined ? `there is nothing at ${path}\n` : `${path} is read with GET\n`);
        return;
      }
      sendAsset(asset, method, outgoing);
      return;
    }
    const abort = new AbortController();
    open.add(abort);
    outgoing.once('close', () => {
      open.delete(abort);
      abort.abort();
    });
    options
      .api(toRequest(incoming, incoming.headers.host ?? `${options.host}:${options.port}`, abort.signal))
      .then((response) => send(response, outgoing))
      .catch((cause: unknown) => {
        options.diagnostics(`! ${method} ${path} failed: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}\n`);
        if (!outgoing.headersSent) outgoing.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        outgoing.end();
        outgoing.destroy();
      });
  });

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
            server.closeAllConnections();
          }),
      });
    });
  });
}
