// Shapes of the platform objects the spike Workers touch. Only what is used.

import type { DurableStorage } from './do-store.ts';

export interface Stub {
  readonly fetch: (request: Request) => Promise<Response>;
}

export interface ObjectNamespace {
  readonly idFromName: (name: string) => unknown;
  readonly get: (id: unknown) => Stub;
}

/** A Worker made from code handed over at run time. */
export interface LoadedWorker {
  readonly getDurableObjectClass: (name: string) => unknown;
}

export interface WorkerCode {
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly mainModule: string;
  /** Text is an ES module; a compiled WebAssembly module is passed as it is. */
  readonly modules: { readonly [name: string]: unknown };
  /** `null` leaves the loaded Worker with no way to open a connection. */
  readonly globalOutbound: null;
  readonly env: { readonly [name: string]: unknown };
  readonly limits?: { readonly cpuMs: number };
}

export interface WorkerLoader {
  readonly get: (name: string, code: () => WorkerCode) => LoadedWorker;
}

export interface ObjectState {
  readonly storage: DurableStorage & { readonly transaction: <T>(closure: () => Promise<T>) => Promise<T> };
  /** Objects inside this one, each with a database of its own. */
  readonly facets: { readonly get: (name: string, start: () => { readonly class: unknown }) => Stub };
}
