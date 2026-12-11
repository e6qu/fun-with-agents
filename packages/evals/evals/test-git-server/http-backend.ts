// A real git server for the git tools: `git http-backend`, the CGI program
// git ships for smart HTTP, run behind a small web server on a loopback port,
// from each git release pinned in `scripts/git-servers.json`. Those releases
// are built by `scripts/fetch-git.sh`; nothing here builds or downloads one,
// and a missing build fails the test that needs it, saying how to make it.
//
// The web server is what a hosting service puts in front of http-backend, and
// no more: it checks a Basic credential when told to and passes the user on as
// REMOTE_USER (without one, http-backend itself refuses a push), it can answer
// a path with a redirect, and it can drop the `Git-Protocol` header, as a proxy
// that does not know it would, so that the server answers in protocol version 0.
// A throttle in front of it can add latency and cap the bandwidth.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createConnection, createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '../../../..');

interface GitServerPin {
  readonly version: string;
}

/** The git releases pinned for these tests, oldest first. */
export const PINNED_VERSIONS: readonly string[] = (JSON.parse(readFileSync(join(repoRoot, 'scripts/git-servers.json'), 'utf8')) as readonly GitServerPin[]).map((pin) => pin.version);

const CACHE = process.env['FWA_GIT_CACHE'] ?? '/opt/toolchains/git';

/** The `git` of a pinned release, built by fetch-git.sh, or an error that says how to build it. */
export function pinnedGit(version: string): string {
  const binary = join(CACHE, `v${version}`, 'bin', 'git');
  if (!existsSync(binary)) {
    throw new Error(`git ${version} is not built at ${binary}. These tests build and download nothing. Build the pinned releases with:\n  FWA_GIT_CACHE=${CACHE} bash scripts/fetch-git.sh`);
  }
  return binary;
}

export interface Served {
  readonly method: string;
  readonly path: string;
  /** The query, with its `?`, or empty. */
  readonly query: string;
  readonly authorization: string | undefined;
  readonly gitProtocol: string | undefined;
  readonly status: number;
}

export interface BackendOptions {
  /** The `git` whose http-backend serves. */
  readonly git: string;
  /** The directory the repositories are under: a request for `/team/project.git/...` is for `<root>/team/project.git`. */
  readonly root: string;
  /** When given, every request must carry exactly this `authorization`, and pushes are made as the user `agent`. */
  readonly authorization?: string;
  /** Requests whose path starts with `from` are answered with this status and a Location of `to` followed by the rest of the path. */
  readonly redirect?: { readonly from: string; readonly to: string; readonly status: number; readonly methods: readonly string[] };
  /** Drops the `Git-Protocol` header, so that the server speaks protocol version 0. */
  readonly dropProtocol?: boolean;
}

export interface Backend {
  /** `http://127.0.0.1:<port>`. */
  readonly origin: string;
  readonly served: readonly Served[];
  readonly close: () => Promise<void>;
}

function body(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolveBody(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

/** Runs http-backend once, as a web server runs a CGI program, and returns its status, headers and body. */
function cgi(git: string, environment: NodeJS.ProcessEnv, input: Buffer): Promise<{ readonly status: number; readonly headers: [string, string][]; readonly body: Buffer }> {
  return new Promise((resolveCgi, reject) => {
    const child = spawn(git, ['http-backend'], { env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      const all = Buffer.concat(out);
      const crlf = all.indexOf('\r\n\r\n');
      const lf = all.indexOf('\n\n');
      const end = crlf !== -1 && (lf === -1 || crlf < lf) ? { at: crlf, length: 4 } : lf !== -1 ? { at: lf, length: 2 } : undefined;
      if (end === undefined) {
        reject(new Error(`http-backend exited with ${String(code)} and no headers: ${Buffer.concat(errors).toString('utf8')}`));
        return;
      }
      let status = 200;
      const headers: [string, string][] = [];
      for (const line of all.subarray(0, end.at).toString('latin1').split(/\r?\n/)) {
        const colon = line.indexOf(':');
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
        else headers.push([name, value]);
      }
      resolveCgi({ status, headers, body: all.subarray(end.at + end.length) });
    });
    child.stdin.end(input);
  });
}

/** Serves http-backend on a loopback port until closed. */
export async function httpBackend(options: BackendOptions): Promise<Backend> {
  const served: Served[] = [];
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://backend');
    const method = request.method ?? 'GET';
    const authorization = request.headers.authorization;
    const header = request.headers['git-protocol'];
    const gitProtocol = typeof header === 'string' ? header : undefined;
    const answer = (status: number, headers: { [name: string]: string }, bytes: Buffer | string): void => {
      served.push({ method, path: url.pathname, query: url.search, authorization, gitProtocol, status });
      response.writeHead(status, headers).end(bytes);
    };
    const input = await body(request);
    const redirect = options.redirect;
    if (redirect !== undefined && url.pathname.startsWith(redirect.from) && redirect.methods.includes(method)) {
      answer(redirect.status, { location: `${redirect.to}${url.pathname.slice(redirect.from.length)}${url.search}`, 'content-type': 'text/plain' }, 'moved');
      return;
    }
    if (options.authorization !== undefined && authorization !== options.authorization) {
      answer(401, { 'www-authenticate': 'Basic realm="fixture"', 'content-type': 'text/plain' }, 'Authentication required for this repository.');
      return;
    }
    const environment: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_PROJECT_ROOT: options.root,
      GIT_HTTP_EXPORT_ALL: '1',
      GATEWAY_INTERFACE: 'CGI/1.1',
      REQUEST_METHOD: method,
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.replace(/^\?/, ''),
      CONTENT_TYPE: request.headers['content-type'] ?? '',
      CONTENT_LENGTH: String(input.length),
      REMOTE_ADDR: '127.0.0.1',
      ...(options.authorization !== undefined ? { REMOTE_USER: 'agent' } : {}),
      ...(gitProtocol !== undefined && options.dropProtocol !== true ? { GIT_PROTOCOL: gitProtocol } : {}),
      ...(request.headers['content-encoding'] !== undefined ? { HTTP_CONTENT_ENCODING: request.headers['content-encoding'] } : {}),
    };
    const ran = await cgi(options.git, environment, input);
    answer(ran.status, Object.fromEntries(ran.headers), ran.body);
  };
  const server = createServer((request, response) => {
    handle(request, response).catch((cause: unknown) => {
      response.writeHead(500, { 'content-type': 'text/plain' }).end(cause instanceof Error ? cause.message : 'the server failed');
    });
  });
  // A connection is kept while a test runs: behind a throttle, the server is done with an answer long before the client has it.
  server.keepAliveTimeout = 300_000;
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    served,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

export interface ThrottleOptions {
  /** Added to every chunk, each way. */
  readonly latencyMs: number;
  /** The most bytes a second sent toward the client. */
  readonly bytesPerSecond: number;
}

export interface Throttle {
  readonly origin: string;
  /** How many bytes have been delivered to clients so far. */
  readonly delivered: () => number;
  readonly close: () => Promise<void>;
}

const TICK_MS = 20;

/**
 * Moves bytes from `from` to `to`, each chunk after `latencyMs`, at most
 * `bytesPerSecond`. When `from` ends, what is queued is still delivered, and
 * then `to` is ended.
 */
function throttled(from: Socket, to: Socket, latencyMs: number, bytesPerSecond: number, onDelivered: (bytes: number) => void): void {
  const queue: { readonly at: number; bytes: Buffer }[] = [];
  let ended = false;
  from.on('data', (chunk: Buffer) => queue.push({ at: Date.now() + latencyMs, bytes: chunk }));
  from.on('end', () => (ended = true));
  from.on('close', () => (ended = true));
  from.on('error', () => (ended = true));
  const timer = setInterval(() => {
    let budget = Math.max(1, Math.floor((bytesPerSecond * TICK_MS) / 1000));
    const now = Date.now();
    while (budget > 0 && queue[0] !== undefined && queue[0].at <= now) {
      const head = queue[0];
      const slice = head.bytes.subarray(0, budget);
      head.bytes = head.bytes.subarray(slice.length);
      if (head.bytes.length === 0) queue.shift();
      budget -= slice.length;
      if (to.destroyed) continue;
      to.write(slice);
      onDelivered(slice.length);
    }
    if (ended && queue.length === 0) {
      clearInterval(timer);
      to.end();
    }
  }, TICK_MS);
  // Nothing more can be delivered once `to` is gone.
  to.on('error', () => clearInterval(timer));
  to.on('close', () => clearInterval(timer));
}

/** A TCP proxy to `origin` that adds latency both ways and caps the bandwidth toward the client. */
export async function throttle(origin: string, options: ThrottleOptions): Promise<Throttle> {
  const target = new URL(origin);
  const sockets = new Set<Socket>();
  let delivered = 0;
  const server = createTcpServer((client) => {
    const upstream = createConnection({ host: target.hostname, port: Number(target.port) });
    sockets.add(client);
    sockets.add(upstream);
    client.on('close', () => sockets.delete(client));
    upstream.on('close', () => sockets.delete(upstream));
    throttled(client, upstream, options.latencyMs, Number.MAX_SAFE_INTEGER, () => undefined);
    throttled(upstream, client, options.latencyMs, options.bytesPerSecond, (bytes) => (delivered += bytes));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    delivered: () => delivered,
    close: () =>
      new Promise((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  };
}

/**
 * The agent's network: a request to `https://<host>/...` goes to `origin` over
 * plain HTTP, as if a TLS front ended there. Any other host is refused.
 */
export function networkTo(host: string, origin: () => string): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.host !== host) throw new Error(`this test's network has no host ${url.host}`);
    return fetch(`${origin()}${url.pathname}${url.search}`, init);
  };
}
