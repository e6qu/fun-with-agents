// The parts of a browser Worker's API the Workers of this host use, as
// small hand-written types. The repository compiles without the DOM library
// (see `wasm-api.ts` in the Python package for the same choice), so the
// globals are read here once and checked, instead of being declared for every
// package. The code of the page and of the frame, which import nothing but the
// pure packages, is compiled against the DOM library itself.

export interface PortMessage {
  readonly data: unknown;
  readonly ports: readonly Port[];
}

/** One end of a message channel. */
export interface Port {
  postMessage(message: unknown, transfer?: readonly unknown[]): void;
  onmessage: ((event: PortMessage) => void) | null;
  close(): void;
}

export interface SyncAccessHandle {
  truncate(size: number): void;
  write(bytes: Uint8Array, options: { readonly at: number }): number;
  flush(): void;
  close(): void;
}

export interface FileHandle {
  getFile(): Promise<{ text(): Promise<string> }>;
  createSyncAccessHandle(): Promise<SyncAccessHandle>;
}

export interface DirectoryHandle {
  getDirectoryHandle(name: string, options: { readonly create: boolean }): Promise<DirectoryHandle>;
  getFileHandle(name: string, options: { readonly create: boolean }): Promise<FileHandle>;
}

/** The global scope of a dedicated Worker. */
export interface WorkerScope {
  /** Posts to whoever started the Worker. */
  postMessage(message: unknown, transfer?: readonly unknown[]): void;
  addEventListener(type: 'message', listener: (event: PortMessage) => void): void;
  addEventListener(type: 'securitypolicyviolation', listener: (event: { readonly effectiveDirective: string }) => void): void;
  readonly location: { readonly origin: string; readonly href: string };
  readonly crossOriginIsolated: boolean;
  /** Ends this Worker: nothing queued for it is handled. */
  close(): void;
  readonly navigator: { readonly storage: { getDirectory(): Promise<DirectoryHandle> } };
}

function isWorkerScope(value: unknown): value is WorkerScope {
  if (typeof value !== 'object' || value === null) return false;
  const has = (name: string, type: string): boolean => typeof Reflect.get(value, name) === type;
  // `importScripts` exists in a Worker's scope and nowhere else.
  return has('postMessage', 'function') && has('addEventListener', 'function') && has('importScripts', 'function') && has('location', 'object') && has('navigator', 'object');
}

/** This Worker's scope. Anywhere else, an error: this code runs in a Worker of a browser and nowhere else. */
export function workerScope(): WorkerScope {
  const scope: unknown = globalThis;
  if (isWorkerScope(scope)) return scope;
  throw new Error('this module runs in a dedicated Worker of a browser');
}

/** What a Worker reports of an error it did not handle, or of a script it could not load (then a plain event, with no message). */
export interface WorkerErrorEvent {
  readonly message?: unknown;
  /** Keeps the error from going on to the scope that started the Worker, as an error of its own. */
  preventDefault(): void;
}

/** A dedicated Worker this Worker started. */
export interface StartedWorker {
  postMessage(message: unknown, transfer?: readonly unknown[]): void;
  addEventListener(type: 'message', listener: (event: PortMessage) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (event: WorkerErrorEvent) => void): void;
  terminate(): void;
}

function isWorkerConstructor(value: unknown): value is new (script: string, options: { readonly name: string }) => StartedWorker {
  return typeof value === 'function';
}

/** Starts a classic Worker from `script`, relative to this Worker's own script. */
export function startWorker(script: string, name: string): StartedWorker {
  const constructor: unknown = Reflect.get(globalThis, 'Worker');
  if (isWorkerConstructor(constructor)) return new constructor(script, { name });
  throw new Error('this Worker cannot start a Worker of its own');
}

interface Channel {
  readonly port1: Port;
  readonly port2: Port;
}

function isChannelConstructor(value: unknown): value is new () => Channel {
  return typeof value === 'function';
}

/** A new message channel. */
export function messageChannel(): Channel {
  const constructor: unknown = Reflect.get(globalThis, 'MessageChannel');
  if (isChannelConstructor(constructor)) return new constructor();
  throw new Error('this host has no MessageChannel');
}

/** Whether `cause` is the browser's error of the given name, such as `NotFoundError`. */
export function isDomError(cause: unknown, name: string): boolean {
  return typeof cause === 'object' && cause !== null && Reflect.get(cause, 'name') === name;
}
