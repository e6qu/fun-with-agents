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

import { transformSync } from 'amaro';
import { LayerId, Millis, none, sha256Hex, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { loadPythonAssets } from '@fwa/python';
import { realmMessage } from '@fwa/ports';
import type { RealmMessageBody } from '@fwa/ports';
import { compileQuickJs, wasiToolPins } from '@fwa/wasm-tools';
import { WorkspaceFs } from '@fwa/workspace-host';
import { programStripper, serveRealm } from '@fwa/workspace-host/realm';
import { PATHS, readRealmInit, typescriptLibrary } from '../messages/messages.ts';
import type { RealmInit } from '../messages/messages.ts';
import { blockStore, openSqliteInMemory, openSqlitePool } from './sqlite.ts';
import { workerScope } from './worker-api.ts';
import type { PortMessage } from './worker-api.ts';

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
 */
async function uncontained(appOrigin: string): Promise<Option<string>> {
  if (self.location.origin === appOrigin) return some("the realm is on the agent's own origin");
  if (self.crossOriginIsolated) return some('the realm is cross-origin isolated, which this design does not ask for');
  const reported = new Promise<boolean>((resolve) => {
    self.addEventListener('securitypolicyviolation', (event) => {
      if (event.effectiveDirective === 'connect-src') resolve(true);
    });
    setTimeout(() => resolve(false), POLICY_REPORT_MS);
  });
  const target = opaque ? new URL(PATHS.realmWorker, `${appOrigin}/`).href : PATHS.realmWorker;
  const reached = await fetch(target, { method: 'HEAD', cache: 'no-store' }).then(
    () => true,
    () => false,
  );
  if (reached) return some('the network is reachable: a request to this origin was answered');
  if (!(await reported)) return some('a request failed, but not because the content security policy forbids connections');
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

async function main(init: RealmInit, appOrigin: string, send: (id: number, body: RealmMessageBody) => void): Promise<(line: string) => void> {
  const fault = await uncontained(appOrigin);
  if (fault.kind === 'Some') throw new Error(`containment: ${fault.value}`);

  const sitePackages = wire.workspacePath.read(init.sitePackages, 'sitePackages');
  const workspaceMount = wire.workspacePath.read(init.workspaceMount, 'workspaceMount');
  if (!sitePackages.ok || !workspaceMount.ok) throw new Error('options: the mount paths are not workspace paths');

  // The realm writes no signals (31): what SQLite prints goes to this Worker's console, as it did.
  const sqliteLog = { info: (text: string) => console.log(`[sqlite] ${text}`), warn: (text: string) => console.warn(`[sqlite] ${text}`) };
  const db = opaque
    ? await openSqliteInMemory({ wasm: init.sqliteWasm, log: sqliteLog })
    : (await openSqlitePool({ wasm: init.sqliteWasm, name: 'fwa-workspace', files: 4, log: sqliteLog })).open('workspace.sqlite');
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

  const quickjs = await compileQuickJs(new Uint8Array(init.quickjsWasm));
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
    // Requests wait in the port until the realm is open: the agent sends none before it is told `Ready`.
    main(init, appOrigin, send).then(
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
