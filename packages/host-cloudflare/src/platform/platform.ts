// Shapes of the Cloudflare platform objects this host touches, written by hand
// so that the host needs no types package (third-party code needs a reason).
// Only what is used is declared. The ambient module declarations that let the
// Worker modules import `cloudflare:workers` are in `cloudflare-workers.d.ts`.

/** A cursor over the rows of one statement. */
export interface SqlCursor {
  /** The rows as arrays of column values, in column order. */
  readonly raw: () => { readonly toArray: () => unknown[][] };
  /** The rows as objects keyed by column name. */
  readonly toArray: () => { readonly [column: string]: unknown }[];
}

/** A Durable Object's SQLite database, reached synchronously (V1). */
export interface SqlStorage {
  readonly exec: (query: string, ...bindings: unknown[]) => SqlCursor;
  readonly databaseSize: number;
}

export interface DurableStorage {
  readonly sql: SqlStorage;
  /**
   * Runs `closure` as one SQLite transaction: its statements are undone when
   * it throws. Nothing else opens a transaction: `BEGIN` and `SAVEPOINT` are
   * refused by the platform.
   */
  readonly transactionSync: <T>(closure: () => T) => T;
  readonly setAlarm: (scheduledTime: number) => Promise<void>;
  readonly getAlarm: () => Promise<number | null>;
  readonly deleteAlarm: () => Promise<void>;
}

/** A Worker made from code handed over at run time (the Worker loader). */
export interface LoadedWorker {
  readonly getDurableObjectClass: (name: string) => unknown;
}

export interface WorkerCode {
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly mainModule: string;
  /** Text is an ES module; `{ data }` is bytes; a compiled WebAssembly module is passed as it is. */
  readonly modules: { readonly [name: string]: unknown };
  /** `null` leaves the loaded Worker with no way to open a connection (section 11). */
  readonly globalOutbound: null;
  readonly env: { readonly [name: string]: unknown };
}

export interface WorkerLoader {
  readonly get: (name: string, code: () => WorkerCode) => LoadedWorker;
}

/** What `fetch` on a stub answers with when the answer is a WebSocket. */
export interface PlatformWebSocket {
  readonly accept: () => void;
  readonly send: (message: string) => void;
  readonly close: (code?: number, reason?: string) => void;
  readonly addEventListener: (type: 'message' | 'close' | 'error', listener: (event: { readonly data?: unknown; readonly code?: number; readonly reason?: string }) => void) => void;
  readonly serializeAttachment: (value: unknown) => void;
  readonly deserializeAttachment: () => unknown;
}

export interface Fetcher {
  readonly fetch: (request: Request) => Promise<Response>;
}

/** The objects inside a Durable Object, each with a database of its own. */
export interface Facets {
  readonly get: (name: string, start: () => { readonly class: unknown }) => Fetcher;
  /** Ends the facet at once, as a crash would: what it had not made durable is gone. */
  readonly abort: (name: string, reason: unknown) => void;
}

export interface ObjectState {
  readonly storage: DurableStorage;
  readonly facets: Facets;
  /** Ends this object at once, as a crash would. The next request starts a new instance. */
  readonly abort: (reason?: string) => void;
  readonly acceptWebSocket: (socket: PlatformWebSocket, tags?: readonly string[]) => void;
  readonly getWebSockets: (tag?: string) => PlatformWebSocket[];
  readonly blockConcurrencyWhile: <T>(closure: () => Promise<T>) => Promise<T>;
  readonly waitUntil: (promise: Promise<unknown>) => void;
}

export interface ObjectNamespace {
  readonly idFromName: (name: string) => unknown;
  readonly get: (id: unknown) => Fetcher;
}

/** A new pair of connected WebSockets: `client` goes in the answer to an upgrade, `server` stays. */
export function webSocketPair(): { readonly client: unknown; readonly server: PlatformWebSocket } {
  const Pair: unknown = Reflect.get(globalThis, 'WebSocketPair');
  if (typeof Pair !== 'function') throw new Error('this runtime has no WebSocketPair');
  const pair: unknown = Reflect.construct(Pair, []);
  const client: unknown = Reflect.get(Object(pair), 0);
  const server: unknown = Reflect.get(Object(pair), 1);
  return { client, server: server as PlatformWebSocket };
}

/** The answer to an upgrade request that hands over `client`. */
export function upgraded(client: unknown): Response {
  const init: ResponseInit & { readonly webSocket: unknown } = { status: 101, webSocket: client };
  return new Response(null, init);
}

/** Reads a `WebSocket` a `Response` carries, which only this platform has. */
export function responseSocket(response: Response): PlatformWebSocket | undefined {
  const socket: unknown = Reflect.get(response, 'webSocket');
  return socket === null || socket === undefined ? undefined : (socket as PlatformWebSocket);
}
