// The agent on Cloudflare (7.3): one Durable Object per session. It runs the
// same `Session` as every host, assembled the same way (`assembleSession`);
// this file opens what differs here. The event log and the project memory are
// the object's own SQLite. The workspace realm is a facet of the object,
// loaded with outbound network disabled. Outbound requests go through the
// egress Worker, which alone holds the secrets (24.4), by service binding.
// Clients speak the protocol of 21.4 over hibernating WebSockets, each of
// which presents the client token first, and timers are backed by the
// object's alarm. The Worker routes a socket to its object only with a ticket
// made with that token, so no object is created for a caller without it.
//
// There is no start other than recovery (K2): the first request, socket
// message or alarm that reaches a new instance opens the session from its log.

import { DurableObject } from 'cloudflare:workers';
import { none, some } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { relayEgressProxy } from '@fwa/egress';
import { selfBundle } from '@fwa/host-browser/messages';
import { QUICKJS_STACK_BYTES, SITE_PACKAGES, assembleSession, parseSessionConfig } from '@fwa/host-node/assemble';
import type { HostProfile } from '@fwa/host-node/assemble';
import { CLOUDFLARE_NO_TYPECHECK } from './no-typecheck.ts';
import { ClientService, MIN_TOKEN_LENGTH, NoticeFanout, RealmClient, consoleTelemetry, observed, observer, sqlStore, tokenDigest, tokenMatches } from '@fwa/runtime';
import type { Observer, OpenedRealm, Session } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { wasmModuleFrom } from '@fwa/wasm-tools';
import { upgraded, webSocketPair } from '../platform/platform.ts';
import type { Fetcher, ObjectNamespace, PlatformWebSocket, WorkerLoader } from '../platform/platform.ts';
import { objectStoreConnection, projectMemoryStore } from '../store/object-sql.ts';
import { alarmTimers } from './alarm-timers.ts';
import { ObjectAlarm } from './object-alarm.ts';
import { admit, attach, attachmentOf, closeSocket, serveSocket } from './client-socket.ts';
import { CLOSE_POLICY_VIOLATION, socketHello } from './socket-messages.ts';
import { SESSION_PAGE_PATH, SESSION_SOCKET_PATH } from './session-address.ts';
import { facetRealm } from './facet-realm.ts';
import { ticketMatches } from './session-ticket.ts';
import { imageLimitProblem } from './stored-values.ts';
import { EGRESS_CALLER_ORIGIN, EGRESS_ORIGIN } from '../egress/egress-names.ts';
import { deployment } from './fwa-deployment.js';

/** The bindings of the agent's Worker. Each is required. */
export interface AgentEnv {
  readonly AGENT: ObjectNamespace;
  readonly LOADER: WorkerLoader;
  /** The egress Worker, by service binding: the only way out (O3, 24.4). */
  readonly EGRESS: Fetcher;
  /** The token the egress Worker asks of its caller. It is that Worker's own credential and opens no upstream. */
  readonly EGRESS_TOKEN: string;
  /** The configuration, as JSON text: the same file the egress Worker is given. */
  readonly CONFIG: string;
  /**
   * The token every client presents as its first message (21.4), at least 32
   * characters. It opens the sessions of this deployment and nothing upstream.
   */
  readonly CLIENT_TOKEN: string;
  /**
   * The deployment's static assets (Workers Static Assets): the web client's
   * code and stylesheets. On the platform they are served without the Worker;
   * a request for one reaches it only where nothing else does.
   */
  readonly ASSETS: Fetcher;
}

/**
 * What this host runs of the build (P7): no WASI tools (7.1), the compiled
 * Python packages it was deployed with (7.2), and no type check (30.3).
 */
export const CLOUDFLARE_PROFILE: HostProfile = {
  wasiTools: 'NotOnThisHost',
  compiledPython: { kind: 'Bundled', wheels: deployment.pythonPackages },
  typecheck: { kind: 'NotOnThisHost', reason: CLOUDFLARE_NO_TYPECHECK },
};

/**
 * How many signals an instance keeps in memory, for `self_traces` and
 * `self_metrics` to read. Every signal is also written to the console, where
 * the platform's logs (Workers Logs, `wrangler tail`) have it; an instance
 * the platform evicts loses only what it kept.
 */
const SIGNALS_KEPT = 10_000;

/**
 * The agent object holds no secret: they are the egress Worker's bindings
 * (24.4), and what comes back from it was redacted there (E7). There is no
 * value here for a redaction to take out of a signal; the egress Worker's own
 * signals pass the redaction of its secrets.
 */
const NO_SECRETS_HERE = (text: string): string => text;

/** The WebSocket close codes for a binary message and for a session that failed (RFC 6455, 7.4.1). */
const CLOSE_UNSUPPORTED_DATA = 1003;
const CLOSE_SERVER_ERROR = 1011;

/**
 * How long a socket may wait to present the token, and how many may wait at
 * once; the upgrade of one more is refused with 503. The same limits as the
 * Node server's channel (W1), which closes the one more with 1013: a socket
 * that has not presented the token holds nothing open but itself, and these
 * bound how many of those a caller can hold.
 */
const HELLO_DEADLINE_MS = 10_000;
const MAX_WAITING_SOCKETS = 16;

/**
 * A WebSocket is not covered by CORS: a page on any site may open one. The
 * token is the control; a page from another origin is refused before that as
 * well. A client that is not a browser sends no `Origin`.
 */
function crossOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  return origin !== null && origin !== new URL(request.url).origin;
}

interface Opened {
  readonly session: Session;
  readonly service: ClientService;
  readonly log: Observer;
}

function bytes(value: unknown, name: string): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error(`${name} was not deployed as bytes`);
}

/** The agent object's class, with the model providers it is given: the vendors' SDKs, or a scripted model in a test. */
export function agentObject(providers: () => readonly ModelProvider[]): new (ctx: never, env: AgentEnv) => object {
  return class Agent extends DurableObject<AgentEnv> {
    private opening: Promise<Opened> | undefined;
    private readonly clients = new Map<PlatformWebSocket, (message: string) => void>();
    /** For each socket of this instance that has sent its first message: whether that was the token. */
    private readonly admissions = new Map<PlatformWebSocket, Promise<boolean>>();
    private expected: Promise<Uint8Array> | undefined;

    /** What happens before a session's configuration is read: written to the console, as every signal here is. */
    private readonly hostLog: Observer = observer(consoleTelemetry(console, 1), 'host', Date.now);
    /** The object's one alarm, for the session's timers and the sockets' deadlines alike. */
    private readonly wakeup = new ObjectAlarm(this.ctx.storage, this.hostLog);

    /** Whether a session has been opened in this object: it is that session for good. */
    private sessionRecorded(): string | undefined {
      const sql = this.ctx.storage.sql;
      const recorded = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_fwa_session'").toArray().length > 0;
      const found = recorded ? sql.exec('SELECT name FROM _fwa_session').toArray()[0]?.['name'] : undefined;
      return typeof found === 'string' ? found : undefined;
    }

    /**
     * The session this object is. It is recorded when the session is first
     * opened, after the event log has made its tables (the log's layout check
     * counts every table but the platform's), and an object is that one
     * session for good.
     */
    private sessionName(asked: string | undefined): string {
      const found = this.sessionRecorded();
      if (found !== undefined) {
        if (asked !== undefined && asked !== found) throw new Error(`this object is the session ${found}, not ${asked}`);
        return found;
      }
      if (asked === undefined) throw new Error('this object was woken before any session was opened in it');
      return asked;
    }

    private recordSessionName(name: string): void {
      this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        sql.exec('CREATE TABLE IF NOT EXISTS _fwa_session (name TEXT NOT NULL)').toArray();
        if (sql.exec('SELECT name FROM _fwa_session').toArray().length === 0) sql.exec('INSERT INTO _fwa_session (name) VALUES (?)', name).toArray();
      });
    }

    private open(asked: string | undefined): Promise<Opened> {
      this.opening ??= this.start(this.sessionName(asked)).catch((cause: unknown) => {
        // A session that could not open is tried again by the next request, from the log.
        this.opening = undefined;
        throw cause;
      });
      return this.opening;
    }

    private async start(name: string): Promise<Opened> {
      const env = this.env;
      const config = parseSessionConfig(env.CONFIG, CLOUDFLARE_PROFILE);
      if (config.browser.kind !== 'NoBrowser') throw new Error('this configuration is for the browser host (browser.kind is "Browser"); on Cloudflare it must be "NoBrowser"');
      const imageProblem = imageLimitProblem(config.images.maxBytes);
      if (imageProblem !== undefined) throw new Error(imageProblem);
      const self =parseJson(selfBundle, deployment.self);
      if (!self.ok) throw new Error(`what the build is made of does not parse at ${self.error.path}`);
      const telemetry = observed(consoleTelemetry(console, SIGNALS_KEPT), config.observability, NO_SECRETS_HERE);
      const log = observer(telemetry, 'host', Date.now).with([['fwa.session', name]]);
      // The event log first: its layout check counts the database's tables, and the project memory adds its own. The
      // platform's own tables are not counted: the alarm, set for a socket's deadline before any session, makes one.
      const store = sqlStore(objectStoreConnection(this.ctx.storage), `the agent object of ${name}`);
      this.recordSessionName(name);
      const facts = projectMemoryStore(this.ctx.storage);
      const fanout = new NoticeFanout();
      const timers = alarmTimers(this.wakeup);
      const start = facetRealm({
        ctx: this.ctx,
        loader: env.LOADER,
        worker: deployment.workspace,
        init: {
          pageCacheBytes: config.filesystem.pageCacheBytes,
          maxFileBytes: config.filesystem.maxFileBytes,
          maxLayerDepth: config.filesystem.maxLayerDepth,
          chunking: config.filesystem.chunking,
          stackBytes: QUICKJS_STACK_BYTES,
          sitePackages: SITE_PACKAGES,
          workspaceMount: config.workingDirectory,
        },
        log: log.as('realm'),
      });
      const egressFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        // The relay client asks that a redirect be an error. This platform has no such mode, so a redirect is
        // not followed and is refused here; the egress Worker never answers with one.
        const request = new Request(input, { ...init, redirect: 'manual' });
        // The egress Worker serves one caller, named by this origin, and asks for its token as well.
        const headers = new Headers(request.headers);
        headers.set('origin', EGRESS_CALLER_ORIGIN);
        const response = await env.EGRESS.fetch(new Request(request, { headers }));
        if (response.status >= 300 && response.status < 400) throw new TypeError(`the egress Worker answered with a redirect (${response.status})`);
        return response;
      };
      const assembled = await assembleSession({
        session: name,
        config,
        self: self.value,
        store,
        facts,
        egress: (recovered, traces) =>
          relayEgressProxy({
            relay: EGRESS_ORIGIN,
            token: () => env.EGRESS_TOKEN,
            fetch: egressFetch,
            parameters: config.egress,
            initialUsage: recovered.usage,
            // The egress Worker hands tokens out and looks for them; one started again learns those it handed out before from each call (E4.2).
            handedOut: recovered.handedOut,
            now: () => timers.now(),
            // The egress Worker continues the trace of the span each request is made in (OB2).
            traceparent: (request) => traces.traceparentOf(request.caller),
          }),
        profile: CLOUDFLARE_PROFILE,
        quickjs: some(wasmModuleFrom(deployment.quickjs)),
        pyodideLock: async () => new TextDecoder('utf-8', { fatal: true }).decode(bytes(deployment.pyodideLock, 'the lock file')),
        openWorkspace: (prelude, realmLog): Promise<OpenedRealm> => RealmClient.open({ start, prelude, hardKillGraceMs: config.processKillGraceMs, log: realmLog }),
        timers,
        providers: providers(),
        telemetry,
        // A fault is logged as an error, on the console (31).
        notify: (notice) => fanout.publish(notice),
        // Nothing reaches an evaluation from here, so a configuration in the `propose` mode does not open on this host.
        evaluation: none,
      });
      return { session: assembled.session, service: new ClientService(assembled.session, fanout, { followQueueLimit: deployment.followQueue, sandbox: { kind: 'Own' }, signals: { kind: 'Memory', keep: SIGNALS_KEPT, reason: 'a Worker has no files: its signals go to the Workers log, as console lines' } }), log };
    }

    async fetch(request: Request): Promise<Response> {
      const match = SESSION_SOCKET_PATH.exec(new URL(request.url).pathname);
      if (match === null || match[1] === undefined) return new Response('not found', { status: 404 });
      if (request.headers.get('upgrade') !== 'websocket') return new Response('the client protocol is spoken over a WebSocket here', { status: 426 });
      if (crossOrigin(request)) return new Response("a WebSocket is accepted only from a page of this deployment's own origin", { status: 403 });
      const name = match[1];
      const now = Date.now();
      // Refused before the handshake: a close sent on a socket before its upgrade is answered does not reach the client here.
      if ((await this.sweep(now)) >= MAX_WAITING_SOCKETS) return new Response(`${MAX_WAITING_SOCKETS} sockets are waiting to present the token; try again later`, { status: 503, headers: { 'retry-after': '10' } });
      // Nothing is opened for a socket until it has presented the token: the session is opened after its Hello.
      const { client, server } = webSocketPair();
      // Accepted for hibernation: the platform keeps it open while this instance is evicted.
      this.ctx.acceptWebSocket(server);
      attach(server, name, now);
      // Closed if it has not presented the token by the deadline: the object's alarm is set for it, and an alarm
      // outlives this instance, which the platform may evict while the socket stays open.
      await this.sweep(now);
      return upgraded(client);
    }

    /** Closes `socket` when it has not presented the token within the deadline. Says whether it did. */
    private closeIfLate(socket: PlatformWebSocket, now: number): boolean {
      const attached = attachmentOf(socket);
      if (attached === undefined || attached.admitted || this.admissions.has(socket) || now - attached.acceptedAt < HELLO_DEADLINE_MS) return false;
      try {
        socket.close(CLOSE_POLICY_VIOLATION, `no Hello with the token within ${HELLO_DEADLINE_MS} ms`);
      } catch {
        // Already closed from the other end.
      }
      return true;
    }

    /**
     * Closes the sockets past their deadline to present the token, sets the
     * alarm for the next deadline, and says how many are still waiting. One
     * whose Hello is being checked counts, and has no deadline any more.
     */
    private async sweep(now: number): Promise<number> {
      let count = 0;
      let next: number | undefined;
      for (const socket of this.ctx.getWebSockets()) {
        const attached = attachmentOf(socket);
        if (attached === undefined || attached.admitted || this.closeIfLate(socket, now)) continue;
        count += 1;
        if (this.admissions.has(socket)) continue;
        const deadline = attached.acceptedAt + HELLO_DEADLINE_MS;
        next = next === undefined ? deadline : Math.min(next, deadline);
      }
      await this.wakeup.sockets(next);
      return count;
    }

    /** Whether `message`, the first a socket sent, is the Hello with the client token. Compared by digest, as over HTTP. */
    private async hello(message: string): Promise<boolean> {
      this.expected ??= tokenDigest(this.env.CLIENT_TOKEN);
      const parsed = parseJson(socketHello, message);
      return parsed.ok && (await tokenMatches(parsed.value.token, await this.expected));
    }

    async webSocketMessage(socket: PlatformWebSocket, message: unknown): Promise<void> {
      if (typeof message !== 'string') {
        socket.close(CLOSE_UNSUPPORTED_DATA, 'the client protocol has no binary messages');
        return;
      }
      const attached = attachmentOf(socket);
      if (attached === undefined) {
        socket.close(CLOSE_POLICY_VIOLATION, 'this socket was not accepted for a session');
        return;
      }
      if (!attached.admitted) {
        const admission = this.admissions.get(socket);
        if (admission === undefined) {
          // A Hello after the deadline is not read: the timer that would have closed the socket went with an earlier instance.
          if (this.closeIfLate(socket, Date.now())) return;
          // The first message, and only as Hello. What the client sends behind it waits for this check.
          const checked = this.hello(message);
          this.admissions.set(socket, checked);
          if (!(await checked)) {
            socket.close(CLOSE_POLICY_VIOLATION, 'the first message must be Hello with the token this deployment was given');
            return;
          }
          admit(socket, attached);
          // One deadline fewer: the alarm is set for the next, if any.
          await this.sweep(Date.now());
          return;
        }
        if (!(await admission)) return;
      }
      let serve = this.clients.get(socket);
      if (serve === undefined) {
        // A socket that has just presented the token, or one an earlier instance served: the session is opened, from its log (K2).
        let opened: Opened;
        try {
          opened = await this.open(attached.session);
        } catch (cause) {
          this.hostLog.error(`the session ${attached.session} could not be opened: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`, [['fwa.session', attached.session]]);
          socket.close(CLOSE_SERVER_ERROR, 'the session could not be opened; see the logs');
          return;
        }
        serve = this.clients.get(socket) ?? serveSocket(socket, opened.service, opened.log.as('server'));
        this.clients.set(socket, serve);
      }
      serve(message);
    }

    async webSocketClose(socket: PlatformWebSocket): Promise<void> {
      const serve = this.clients.get(socket);
      this.clients.delete(socket);
      this.admissions.delete(socket);
      if (serve !== undefined) closeSocket(serve, socket);
      try {
        socket.close(1000, 'closed');
      } catch {
        // Already closed from the other end.
      }
      await this.sweep(Date.now());
    }

    async alarm(): Promise<void> {
      const now = Date.now();
      this.wakeup.fired(now);
      // Two kinds of wakeup share the alarm. A socket past its deadline to present the token is closed.
      await this.sweep(now);
      // A session's timer may have been due while the object was gone: opening is recovering, and the session sets
      // its timers again, and the alarm with them. An object no socket has presented the token to holds no session,
      // and none is opened for it.
      if (this.sessionRecorded() !== undefined) await this.open(undefined);
    }
  };
}

/**
 * What the agent's Worker answers (21.4). At a session's address,
 * `/sessions/<name>/`, the web client's page, which opens the session's
 * socket. At `/sessions/<name>/connect`, the session's object, once the Worker
 * has checked what it can without one: naming an object is what creates it,
 * so a request is refused here, before `idFromName`, unless it is an upgrade
 * from no other origin that carries the session's ticket. Without the client
 * token no object is created, whatever names are asked for. The ticket is
 * checked before the upgrade, so that a page, which cannot see why its
 * socket did not open, can ask the same address over HTTP and be told 401
 * when the ticket is wrong. The object checks the upgrade and the origin
 * again, and the token itself in the socket's first message. Anything else is
 * the deployment's static assets.
 */
export async function routeRequest(request: Request, env: AgentEnv): Promise<Response> {
  const url = new URL(request.url);
  const page = SESSION_PAGE_PATH.exec(url.pathname);
  if (page !== null && page[1] !== undefined) {
    if (page[2] === '') return new Response(null, { status: 308, headers: { location: `/sessions/${page[1]}/${url.search}` } });
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('only GET and HEAD', { status: 405, headers: { allow: 'GET, HEAD' } });
    const headers = {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': deployment.page.contentSecurityPolicy,
      'x-content-type-options': 'nosniff',
      // A deployment names its files by their content: a page kept from an earlier one would ask for files that are gone.
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    };
    return new Response(request.method === 'HEAD' ? null : deployment.page.html, { headers });
  }
  const match = SESSION_SOCKET_PATH.exec(url.pathname);
  if (match === null || match[1] === undefined) return env.ASSETS.fetch(request);
  if (crossOrigin(request)) return new Response("a WebSocket is accepted only from a page of this deployment's own origin", { status: 403 });
  // A deployment whose token is too short to be its secret serves no session, rather than one anybody could open.
  if (env.CLIENT_TOKEN.length < MIN_TOKEN_LENGTH) return new Response(`this deployment's CLIENT_TOKEN is shorter than ${MIN_TOKEN_LENGTH} characters, so it serves no session`, { status: 500 });
  const name = match[1];
  const ticket = url.searchParams.get('ticket');
  if (ticket === null || !(await ticketMatches(env.CLIENT_TOKEN, name, ticket))) {
    return new Response(`a session's socket is opened at /sessions/${name}/connect?ticket=<its ticket>, made with the client token (21.4)`, { status: 401 });
  }
  if (request.headers.get('upgrade') !== 'websocket') return new Response('the client protocol is spoken over a WebSocket here', { status: 426 });
  return env.AGENT.get(env.AGENT.idFromName(name)).fetch(request);
}
