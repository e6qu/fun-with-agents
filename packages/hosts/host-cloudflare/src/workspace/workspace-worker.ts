// The workspace realm on Cloudflare (7.3, section 11): a Durable Object facet
// of the agent object, loaded from this Worker with outbound network disabled
// (`globalOutbound: null`) and no bindings. It owns the workspace database,
// which is the facet's own SQLite storage, and runs the executors. What it
// does once open is what the realm does on every host (`serveRealm`); this
// file is how it starts here.
//
// The agent object opens one WebSocket to it per realm. The first message is
// the realm's options; then each message is one encoded request or answer of
// the realm protocol. A kill is the agent object aborting the facet: whatever
// it had not committed is undone when the next instance opens the store (S4).
//
// The Worker is loaded without Node compatibility, and with a stand-in for the
// global `location`, which the interpreter's loader resolves its own files
// against and then reads none of (owner's decision, 2026-12-01; V10).

import './type-remover.ts';
import { transformSync } from 'amaro';
import { DurableObject } from 'cloudflare:workers';
import { LayerId, Millis, none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { adoptCompiledPythonAssets } from '@fwa/python';
import type { BundledLibrary } from '@fwa/python';
import { realmMessage } from '@fwa/ports';
import type { RealmMessageBody } from '@fwa/ports';
import { wasmModuleFrom } from '@fwa/wasm-tools';
import { WorkspaceFs } from '@fwa/workspace-host';
import { programStripper, serveRealm } from '@fwa/workspace-host/realm';
import { upgraded, webSocketPair } from '../platform/platform.ts';
import { openJournaledStore } from '../store/journal-store.ts';
import { modules } from './fwa-workspace-modules.js';
import { REALM_CHANNEL_URL, realmInit } from './realm-init.ts';
import type { RealmInit } from './realm-init.ts';

/** What the platform says when a Worker loaded with no outbound network calls `fetch`. */
const NO_OUTBOUND = /not permitted to access the internet/;

function now(): Millis {
  const value = Date.now();
  if (Millis.is(value)) return value;
  throw new Error('the clock is before 1970');
}

function bytes(value: unknown, name: string): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error(`${name} was not loaded as bytes`);
}

/**
 * S6 on this host: the realm starts only when it has no bindings and the
 * platform itself refuses it the network. A request is tried; anything but
 * the platform's refusal (an answer, or a failure for another reason) means
 * the realm is not contained.
 */
async function uncontained(env: unknown): Promise<Option<string>> {
  if (typeof env !== 'object' || env === null || Object.keys(env).length > 0) return some('the workspace Worker was given bindings');
  try {
    await fetch('https://workspace.invalid/containment-check');
    return some('the network is reachable: a request was answered');
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (!NO_OUTBOUND.test(message)) return some(`a request failed, but not because the platform refused it the network: ${message}`);
  }
  return none;
}

/** A stand-in for the browser's `location`, which the interpreter's loader resolves paths against and reads nothing through. */
function installLocationStandIn(): void {
  if (Reflect.get(globalThis, 'location') === undefined) Reflect.set(globalThis, 'location', new URL('https://workspace.invalid/'));
}

interface Channel {
  readonly send: (message: string) => void;
  readonly onMessage: (receive: (message: string) => void) => void;
}

export class Workspace extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    if (request.url !== REALM_CHANNEL_URL || request.headers.get('upgrade') !== 'websocket') return new Response('the workspace answers its agent object only', { status: 404 });
    const { client, server } = webSocketPair();
    server.accept();
    let handler: ((message: string) => void) | undefined;
    const waiting: string[] = [];
    server.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      if (handler === undefined) waiting.push(event.data);
      else handler(event.data);
    });
    const channel: Channel = {
      send: (message) => server.send(message),
      onMessage: (receive) => {
        handler = receive;
        for (const message of waiting.splice(0)) receive(message);
      },
    };
    void this.open(channel).catch((cause: unknown) => {
      channel.send(realmMessage.encode({ id: 0, body: { kind: 'Fault', detail: cause instanceof Error ? cause.message : 'the realm could not start' } }));
    });
    return upgraded(client);
  }

  /** Reads the options, checks containment, opens the database and starts serving. */
  private async open(channel: Channel): Promise<void> {
    const first = await new Promise<string>((resolve) => channel.onMessage(resolve));
    const parsed = parseJson(realmInit, first);
    if (!parsed.ok) throw new Error(`options: ${parsed.error.path}: expected ${parsed.error.expected}`);
    const init: RealmInit = parsed.value;
    const fault = await uncontained(this.env);
    if (fault.kind === 'Some') throw new Error(`containment: ${fault.value}`);

    const sitePackages = wire.workspacePath.read(init.sitePackages, 'sitePackages');
    const workspaceMount = wire.workspacePath.read(init.workspaceMount, 'workspaceMount');
    if (!sitePackages.ok || !workspaceMount.ok) throw new Error('options: the mount paths are not workspace paths');

    // The store undoes what an earlier instance wrote and never committed, before anything reads (S4).
    const store = openJournaledStore(this.ctx.storage).store;
    const existed = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'layers'").toArray().length > 0;
    let counter = 0;
    const fsOptions = {
      store,
      now,
      newLayerId: (): LayerId => {
        const text = `L${Date.now().toString(36)}-${(counter++).toString(36)}`;
        if (LayerId.is(text)) return text;
        throw new Error('could not form a layer id');
      },
      pageCacheBytes: init.pageCacheBytes,
      maxFileBytes: init.maxFileBytes,
      maxLayerDepth: init.maxLayerDepth,
      chunking: init.chunking,
    };
    let fs: WorkspaceFs;
    let root: LayerId;
    if (existed) {
      fs = WorkspaceFs.open(fsOptions);
      const layer = fs.layers()[0];
      if (layer === undefined) throw new Error('the workspace database has no layers');
      root = layer.id;
    } else {
      const created = WorkspaceFs.create(fsOptions);
      fs = created.fs;
      root = created.root;
    }

    installLocationStandIn();
    const libraries: BundledLibrary[] = modules.libraries.map((library) => ({ wheel: library.wheel, path: library.path, module: wasmModuleFrom(library.module) }));
    const interpreterSha256 = wire.sha256.read(modules.interpreterSha256, 'interpreterSha256');
    if (!interpreterSha256.ok) throw new Error('the build did not record the interpreter as a hash');
    const assets = adoptCompiledPythonAssets({
      module: wasmModuleFrom(modules.interpreter),
      wasmSha256: interpreterSha256.value,
      stdlib: bytes(modules.stdlib, 'the standard library'),
      lock: bytes(modules.lock, 'the lock file'),
      libraries,
    });
    if (!assets.ok) throw new Error(`the Python interpreter could not be loaded: ${assets.error.kind}`);

    const send = (id: number, body: RealmMessageBody): void => channel.send(realmMessage.encode({ id, body }));
    const receive = serveRealm({
      fs,
      quickjs: some(wasmModuleFrom(modules.quickjs)),
      python: some(assets.value),
      // WASI tools are not in this host's manifest (7.1): the hard limit would be their only stop.
      wasiTools: new Map(),
      sitePackages: sitePackages.value,
      workspaceMount: workspaceMount.value,
      // The compiler's source would not fit in this Worker beside the interpreter (3.8): no TypeScript indexer here.
      typescriptCompiler: none,
      typescriptLibrary: none,
      stripTypes: programStripper((source) => transformSync(source, { mode: 'strip-only' }).code),
      stackBytes: init.stackBytes,
      send,
      // Crash-only (K1): the facet ends at once, and with it whatever was not committed.
      end: () => this.ctx.abort('the realm ended itself'),
      // Requests are calls into the object, taken between tasks: a running program hears no kill.
      readWaiting: none,
    });
    send(0, { kind: 'Ready', root, database: existed ? 'Opened' : 'Created' });
    channel.onMessage(receive);
  }
}

export default {
  fetch: (): Response => new Response('the workspace is a facet of its agent object', { status: 404 }),
};
