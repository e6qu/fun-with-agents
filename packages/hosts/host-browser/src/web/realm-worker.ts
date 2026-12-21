// The workspace realm in the browser (7.3, section 11): a Worker on the
// sandbox origin. It owns the workspace database, in that origin's private
// file system, and runs the executors. What it does once open is what the
// realm does on every host (`serveRealm`); this file is how it starts here.
//
// The realm fetches nothing: the frame that starts it hands over the binaries
// the agent fetched. It checks its own containment before doing anything and
// refuses to start otherwise (S6): the response that carried this script must
// have come with a policy that forbids every connection, and this must not be
// the agent's origin.
//
// On a static host the realm is a classic script started from a blob in an
// opaque frame (see `page/frame.ts`). It then has the frame's policy, which it
// inherits, and no origin and no storage of its own: the workspace is a
// database in its memory, which lasts as long as it does. That is a departure
// from S3, which the configuration states by naming the sandbox origin "null".
// A page may keep that database for it (the demo, in IndexedDB): the realm
// then starts from what the page kept, and sends the page its database each
// time it has committed a change, before its next answer to the agent leaves
// (`keptSend`). So what is kept is never behind what the agent was told.

import { transformSync } from 'amaro';
import { LayerId, Millis, none, sha256Hex, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { loadPythonAssets } from '@fwa/python';
import { realmMessage } from '@fwa/ports';
import type { RealmMessageBody } from '@fwa/ports';
import { compileQuickJsNow, wasiToolPins } from '@fwa/wasm-tools';
import { WorkspaceFs } from '@fwa/workspace-host';
import { programStripper, serveRealm } from '@fwa/workspace-host/realm';
import { PATHS, REALM_LISTENING, readRealmInit, readWorkspaceSaved, typescriptLibrary } from '../messages/messages.ts';
import type { RealmInit, WorkspaceSave } from '../messages/messages.ts';
import { blockStore, closeSqlitePools, openSqliteInMemory, openSqlitePool } from './sqlite.ts';
import type { MemoryDatabase } from './sqlite.ts';
import { workerScope } from './worker-api.ts';
import type { Port, PortMessage } from './worker-api.ts';

const self = workerScope();

/** How long the policy's own report of a blocked request is waited for. */
const POLICY_REPORT_MS = 3000;

function now(): Millis {
  const value = Date.now();
  if (Millis.is(value)) return value;
  throw new Error('the clock is before 1970');
}

/** Whether this realm runs in an opaque origin, started from a blob by a sandboxed frame. */
const opaque = self.location.origin === 'null';

/**
 * S6 for this host. A request to this very origin is tried, or to the app's
 * when the realm has no origin of its own to ask: with the policy the realm
 * runs under, the browser stops it before it leaves and says so. Anything
 * else, a response or a failure the policy did not cause, means the realm is
 * not contained. Returns what is wrong, or nothing.
 *
 * Text run as code is tried next. It needs no network, so its refusal is the
 * policy's alone, and it shows whether this browser reports what its policy
 * stops in a Worker at all: WebKit stops both and reports neither. There the
 * refused request is taken as the policy's, since text was refused too.
 */
async function uncontained(appOrigin: string): Promise<Option<string>> {
  if (self.location.origin === appOrigin) return some("the realm is on the agent's own origin");
  if (self.crossOriginIsolated) return some('the realm is cross-origin isolated, which this design does not ask for');
  const directives: string[] = [];
  const seen: (() => void)[] = [];
  self.addEventListener('securitypolicyviolation', (event) => {
    directives.push(event.effectiveDirective);
    for (const notify of seen) notify();
  });
  /** Whether the policy reported a stop of this kind, waiting a while for it. */
  const reported = (directive: string): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const check = (): void => {
        if (directives.some((found) => found === directive || found.startsWith(`${directive}-`))) resolve(true);
      };
      seen.push(check);
      check();
      setTimeout(() => resolve(false), POLICY_REPORT_MS);
    });
  const target = opaque ? new URL(PATHS.realmWorker, `${appOrigin}/`).href : PATHS.realmWorker;
  const reached = await fetch(target, { method: 'HEAD', cache: 'no-store' }).then(
    () => true,
    () => false,
  );
  if (reached) return some('the network is reachable: a request to this origin was answered');
  let ranText = true;
  try {
    // A deliberate attempt: the policy must refuse it.
    new Function('return 1')();
  } catch {
    ranText = false;
  }
  if (ranText) return some('the policy lets text run as code');
  const reports = await reported('script-src');
  if (reports && !(await reported('connect-src'))) return some('a request failed, but not because the content security policy forbids connections');
  return none;
}

/**
 * Pyodide's loader reads the interpreter and the standard library itself, from
 * where it was loaded, before the hooks that hand it the checked bytes run
 * (`interpreter.ts`). Here that would be a request, which the policy forbids.
 * From now on `fetch` in this realm answers those two reads with nothing, since
 * what they return is never used, and refuses everything else by name. This is
 * tidiness: the policy is what contains the realm, and it is checked first.
 */
function answerLoaderReads(): void {
  const unused = /\/(pyodide\.asm\.wasm|python_stdlib\.zip)$/;
  const local = (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (unused.test(new URL(url, self.location.href).pathname)) return Promise.resolve(new Response(new Uint8Array(0), { status: 200 }));
    return Promise.reject(new TypeError(`the workspace realm has no network: ${url}`));
  };
  Object.defineProperty(self, 'fetch', { configurable: false, writable: false, value: local });
}

type Send = (id: number, body: RealmMessageBody) => void;

/** Where the page keeps this realm's workspace, when it does: the database it kept, and the port to send it changes on. */
interface Kept {
  readonly stored: Option<ArrayBuffer>;
  readonly saves: Port;
}

/**
 * `send`, holding each message until the page has kept every change committed
 * before it was sent. While a save is out, what is sent waits behind it, in
 * order. Once the page says it did not keep one, the realm keeps its workspace
 * in memory alone and holds nothing more.
 */
function keptSend(memory: MemoryDatabase, kept: Kept, send: Send): Send {
  const saves = kept.saves;
  const waiting: (() => void)[] = [];
  let keeping = true;
  // A database the page gave is kept as it is; a new one is kept before the realm says it is ready.
  let savedAt = kept.stored.kind === 'Some' ? memory.changes() : -1;
  let out: { readonly sequence: number; readonly changes: number } | undefined;
  let sequence = 0;
  const pump = (): void => {
    if (out !== undefined) return;
    const changes = memory.changes();
    const image = keeping && changes !== savedAt ? memory.image() : undefined;
    if (image !== undefined) {
      sequence += 1;
      out = { sequence, changes };
      const save: WorkspaceSave = { kind: 'Save', sequence, database: image.buffer };
      saves.postMessage(save, [image.buffer]);
      return;
    }
    for (const release of waiting.splice(0)) release();
  };
  saves.onmessage = (event: PortMessage) => {
    const saved = readWorkspaceSaved(event.data);
    if (saved === undefined || out === undefined || saved.sequence !== out.sequence) throw new Error('the page answered a save that was not asked of it');
    savedAt = out.changes;
    out = undefined;
    if (saved.kept === 'NotStored') keeping = false;
    pump();
  };
  return (id, body) => {
    waiting.push(() => send(id, body));
    pump();
  };
}

async function main(init: RealmInit, appOrigin: string, kept: Option<Kept>, direct: Send, port: Port): Promise<(line: string) => void> {
  const fault = await uncontained(appOrigin);
  if (fault.kind === 'Some') throw new Error(`containment: ${fault.value}`);

  const sitePackages = wire.workspacePath.read(init.sitePackages, 'sitePackages');
  const workspaceMount = wire.workspacePath.read(init.workspaceMount, 'workspaceMount');
  if (!sitePackages.ok || !workspaceMount.ok) throw new Error('options: the mount paths are not workspace paths');

  // The realm writes no signals (31): what SQLite prints goes to this Worker's console.
  const sqliteLog = { info: (text: string) => console.log(`[sqlite] ${text}`), warn: (text: string) => console.warn(`[sqlite] ${text}`) };
  const memory = opaque ? await openSqliteInMemory({ wasm: init.sqliteWasm, log: sqliteLog, image: kept.kind === 'Some' ? kept.value.stored : none }) : undefined;
  const db = memory !== undefined ? memory.db : (await openSqlitePool({ wasm: init.sqliteWasm, name: 'fwa-workspace', files: 4, log: sqliteLog })).open('workspace.sqlite');
  const send = memory !== undefined && kept.kind === 'Some' ? keptSend(memory, kept.value, direct) : direct;
  // A database that was created and never committed to has no tables, and is created again.
  const existed = Number(db.selectValue('SELECT count(*) FROM sqlite_master')) > 0;
  let counter = 0;
  const fsOptions = {
    store: blockStore(db),
    now,
    newLayerId: (): LayerId => {
      const text = `L${Date.now().toString(36)}-${(counter++).toString(36)}`;
      if (LayerId.is(text)) return text;
      throw new Error('could not form a layer id');
    },
    pageCacheBytes: init.pageCacheBytes,
    maxFileBytes: init.maxFileBytes,
    maxLayerDepth: init.maxLayerDepth,
    chunking: { minBytes: init.chunkMinBytes, averageBytes: init.chunkAverageBytes, maxBytes: init.chunkMaxBytes },
  };
  let fs: WorkspaceFs;
  let root: LayerId;
  let database: 'Created' | 'Opened';
  if (existed) {
    fs = WorkspaceFs.open(fsOptions);
    const first = fs.layers()[0];
    if (first === undefined) throw new Error('the workspace database has no layers');
    root = first.id;
    database = 'Opened';
  } else {
    const created = WorkspaceFs.create(fsOptions);
    fs = created.fs;
    root = created.root;
    database = 'Created';
  }

  // On this thread, as in the agent's Worker: WebKit's asynchronous compile in a Worker has been seen not to settle.
  const quickjs = compileQuickJsNow(new Uint8Array(init.quickjsWasm));
  answerLoaderReads();
  const assets = await loadPythonAssets({ wasm: new Uint8Array(init.pyodideWasm), stdlib: new Uint8Array(init.pyodideStdlib), lock: new Uint8Array(init.pyodideLock) });
  if (!assets.ok) throw new Error(`the Python interpreter could not be loaded: ${assets.error.kind}`);

  // The tools are this build's own, each with the hash the build pins: a binary that is another, or one more
  // or one fewer than the build has, stops the realm before any program runs (S8). Each is compiled when it
  // is first run: the memory ceiling of that run is part of the compiled module.
  const wasiTools = new Map<string, Uint8Array>();
  for (const tool of init.wasiTools) {
    const pin = wasiToolPins.find((entry) => entry.name === tool.name);
    if (pin === undefined) throw new Error(`options: ${tool.name} is not a tool of this build`);
    if (wasiTools.has(tool.name)) throw new Error(`options: the tool ${tool.name} is named twice`);
    const bytes = new Uint8Array(tool.wasm);
    const actual = sha256Hex(bytes);
    if (actual !== pin.sha256) throw new Error(`the tool ${tool.name} is not the pinned binary: expected sha256 ${pin.sha256}, found ${actual}`);
    wasiTools.set(tool.name, bytes);
  }
  for (const pin of wasiToolPins) if (!wasiTools.has(pin.name)) throw new Error(`options: the tool ${pin.name} was not given`);

  // The compiler's source is some megabytes and most sessions never index: it is decoded when first asked for.
  let compilerSource: Option<string> = none;
  const typescriptCompiler = (): string => {
    if (compilerSource.kind === 'Some') return compilerSource.value;
    const source = new TextDecoder('utf-8', { fatal: true }).decode(init.typescript);
    compilerSource = some(source);
    return source;
  };

  // The library files are some megabytes too, and only a type check reads them: decoded and parsed at the first.
  let libraryFiles: Option<ReadonlyMap<string, string>> = none;
  const libraryMap = (): ReadonlyMap<string, string> => {
    if (libraryFiles.kind === 'Some') return libraryFiles.value;
    const parsed = parseJson(typescriptLibrary, new TextDecoder('utf-8', { fatal: true }).decode(init.typescriptLibrary));
    if (!parsed.ok) throw new Error(`the TypeScript library the realm was given does not parse at ${parsed.error.path}`);
    const files = new Map(parsed.value.map((file) => [file.name, file.text]));
    libraryFiles = some(files);
    return files;
  };
  const typescriptLibraryFile = (fileName: string): Option<string> => {
    const text = libraryMap().get(fileName);
    return text === undefined ? none : some(text);
  };

  const receive = serveRealm({
    fs,
    quickjs: some(quickjs),
    python: some(assets.value),
    wasiTools,
    onWasiTimeout: () => {
      // WebKit can keep a terminated Worker in Wasm with its OPFS locks.
      // Unwind before committing, close the channel so no fault or late
      // reply races the agent's hard kill, and release the pool explicitly.
      port.close();
      self.close();
      void closeSqlitePools().catch((error: unknown) => console.warn('workspace close failed', error));
      throw new Error('WASI wall limit reached');
    },
    sitePackages: sitePackages.value,
    workspaceMount: workspaceMount.value,
    typescriptCompiler: some(typescriptCompiler),
    typescriptLibrary: some(typescriptLibraryFile),
    // The same type remover, at the same version, that Node has built in.
    stripTypes: programStripper((source) => transformSync(source, { mode: 'strip-only' }).code),
    stackBytes: init.stackBytes,
    send,
    // The Worker handles nothing more. The agent's side then has the frame terminate it, which is what reports the end.
    end: () => self.close(),
    // A Worker reads its messages only between tasks, and this realm is not cross-origin isolated (no
    // SharedArrayBuffer): a running program hears no kill, and is ended by terminating the Worker (7.1).
    readWaiting: none,
  });
  send(0, { kind: 'Ready', root, database });
  return receive;
}

// The one message the frame posts: what to start with, and the port to the agent.
let started = false;
self.addEventListener('message', (event) => {
  if (started) return;
  started = true;
  {
    const port = event.ports[0];
    if (port === undefined) throw new Error('the realm was started without a port to the agent');
    const send = (id: number, body: RealmMessageBody): void => port.postMessage(realmMessage.encode({ id, body }));
    const data = event.data;
    const appOrigin: unknown = typeof data === 'object' && data !== null ? Reflect.get(data, 'appOrigin') : undefined;
    const init = readRealmInit(typeof data === 'object' && data !== null ? Reflect.get(data, 'init') : undefined);
    if (typeof init === 'string' || typeof appOrigin !== 'string') {
      send(0, { kind: 'Fault', detail: `options: ${typeof init === 'string' ? init : 'the app origin is not given'}` });
      return;
    }
    // The second port, when the frame passes one, is to the page that keeps the workspace; with it, what the page kept.
    const saves = event.ports[1];
    const stored: unknown = typeof data === 'object' && data !== null ? Reflect.get(data, 'stored') : undefined;
    const kept: Option<Kept> = saves === undefined ? none : some({ saves, stored: stored instanceof ArrayBuffer ? some(stored) : none });
    // Requests wait in the port until the realm is open: the agent sends none before it is told `Ready`.
    main(init, appOrigin, kept, send, port).then(
      (receive) => {
        port.onmessage = (message: PortMessage) => {
          if (typeof message.data === 'string') receive(message.data);
        };
      },
      // Whatever stops the realm from starting is told to the agent as a refusal.
      (cause: unknown) => send(0, { kind: 'Fault', detail: cause instanceof Error ? cause.message : 'the realm could not start' }),
    );
  }
});

// Said once the listener above is there: the frame sends the start message only then (`REALM_LISTENING`).
self.postMessage(REALM_LISTENING);
