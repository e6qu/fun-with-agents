// The workspace realm as a WebAssembly component (7.3, wasmtime). What it
// does once open is what the realm does on every host (`serveRealm`); this
// file is how it starts here. Its world imports the workspace database and
// nothing else: no network, no secrets, no other database. The host runs it
// in a store of its own and carries the agent's lines to `deliver`.
//
// The engine the component is built on (SpiderMonkey, interpreted) has no
// WebAssembly of its own, so QuickJS, Pyodide and the WASI tools cannot run
// here: the realm answers the typed file operations, the shell's built-in
// commands, git and the host's mount requests, and refuses programs by name.

import { absurd, LayerId, Millis, none } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import type { RealmMessageBody } from '@fwa/ports';
import { realmMessage, realmRequest } from '@fwa/ports';
import { WorkspaceFs } from '@fwa/workspace-host';
import { serveRealm } from '@fwa/workspace-host/realm';
import { realmOptions, WORKSPACE_DATABASE } from './realm-options.ts';
import { blockStore, openDatabase } from './sql.ts';

interface Delivery {
  readonly messages: readonly string[];
  readonly ended: string | undefined;
}

/**
 * Whether a message completes the delivery of the request it answers: its final
 * answer, or a program's tool call, which the host must answer before the
 * program goes on. A switch, so that a new kind of message does not type-check
 * until it is placed here; a final answer left out would make `settle` wait for ever.
 */
function endsDelivery(body: RealmMessageBody): boolean {
  switch (body.kind) {
    case 'Ready':
    case 'FsDone':
    case 'SharedRewindStatus':
    case 'SharedTreeDone':
    case 'ProcessDone':
    case 'Done':
    case 'Overlays':
    case 'WheelDone':
    case 'GitDone':
    case 'NpmDone':
    case 'Fault':
    case 'HostCall':
      return true;
    case 'Started':
      return false;
    default:
      return absurd(body);
  }
}

function now(): Millis {
  const value = Date.now();
  if (Millis.is(value)) return value;
  throw new Error('the clock is before 1970');
}

let outbox: string[] = [];
let ended: string | undefined;
let receive: ((line: string) => void) | undefined;
/** The request being delivered, and whether its last message has been sent. */
let current = { id: -1, finished: false };

function send(id: number, body: RealmMessageBody): void {
  outbox.push(realmMessage.encode({ id, body }));
  if (id === current.id && endsDelivery(body)) current = { id, finished: true };
}

function take(): Delivery {
  const messages = outbox;
  outbox = [];
  return { messages, ended };
}

function open(text: string): void {
  const parsed = parseJson(realmOptions, text);
  if (!parsed.ok) throw new Error(`options: ${parsed.error.path}: expected ${parsed.error.expected}`);
  const options = parsed.value;
  const sitePackages = wire.workspacePath.read(options.sitePackages, 'sitePackages');
  const workspaceMount = wire.workspacePath.read(options.workspaceMount, 'workspaceMount');
  if (!sitePackages.ok || !workspaceMount.ok) throw new Error('options: the mount paths are not workspace paths');

  const db = openDatabase(WORKSPACE_DATABASE);
  const store = blockStore(db);
  // A database that was created and never committed to has no tables, and is created again.
  const existed = store.prepare("SELECT count(*) FROM sqlite_master WHERE type = 'table'").get([]);
  store.commit();
  const tables = existed.kind === 'Some' ? existed.value[0] : 0;
  let counter = 0;
  const fsOptions = {
    store,
    now,
    newLayerId: (): LayerId => {
      const text = `L${Date.now().toString(36)}-${(counter++).toString(36)}`;
      if (LayerId.is(text)) return text;
      throw new Error('could not form a layer id');
    },
    pageCacheBytes: options.pageCacheBytes,
    maxFileBytes: options.maxFileBytes,
    maxLayerDepth: options.maxLayerDepth,
    chunking: options.chunking,
  };
  let fs: WorkspaceFs;
  let root: LayerId;
  let database: 'Created' | 'Opened';
  if (typeof tables === 'number' && tables > 0) {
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

  receive = serveRealm({
    fs,
    quickjs: none,
    python: none,
    wasiTools: new Map(),
    sitePackages: sitePackages.value,
    workspaceMount: workspaceMount.value,
    typescriptCompiler: none,
    typescriptLibrary: none,
    // Only JavaScript programs have their types removed, and there are none here.
    stripTypes: () => ({ ok: false, message: 'this host has no JavaScript executor' }),
    stackBytes: options.stackBytes,
    send,
    end: () => {
      ended = 'the realm ended itself after a fault';
      receive = undefined;
    },
    // Requests come in as calls of the component, one at a time: a running program hears no kill.
    readWaiting: none,
  });
  send(0, { kind: 'Ready', root, database });
}

/**
 * Runs the realm's own work until the request has its answer: the component's
 * event loop runs only while an export is called. So a message sent after the
 * answer waits for the next `deliver`; no program runs here today, and one that
 * goes on after `HostReturn` or `Kill` is answered would need a pump of its own.
 */
async function settle(): Promise<void> {
  while (!current.finished && ended === undefined) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export const serve = {
  start(options: string): Delivery {
    if (receive !== undefined || ended !== undefined) throw new Error('this realm was already started; the host starts a new instance for each realm');
    try {
      open(options);
    } catch (cause) {
      send(0, { kind: 'Fault', detail: cause instanceof Error ? cause.message : 'the realm could not start' });
      ended = 'the realm could not start';
    }
    return take();
  },

  async deliver(line: string): Promise<Delivery> {
    if (receive === undefined) return { messages: [], ended: ended ?? 'the realm was not started' };
    // Parsed here only for its id, so that the delivery knows which answer it waits for; the realm parses it again.
    const parsed = parseJson(realmRequest, line);
    const id = parsed.ok ? parsed.value.id : -1;
    current = { id, finished: false };
    receive(line);
    if (id >= 0) await settle();
    return take();
  },
};
