// The workspace realm on Node and Deno (7.3, section 11): a child process that
// owns the workspace database and runs the executors. It is started under the
// runtime's permission model with no network, no child processes and write
// access to its database directory only. It checks that itself before doing
// anything, and refuses to start otherwise (S6).
//
// This module is what both runtimes share. What each does differently, the
// containment check above all, comes in as a `RealmRuntime` from the entry
// module the realm was started with: `realm-node.ts` or `realm-deno.ts`.

import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { basename } from 'node:path';
import process from 'node:process';
import { LayerId, Millis, none, sha256Hex, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { onLines } from './lines.ts';
import { holdRealmLock } from './realm-lock.ts';
import { realmOptions, realmRecovery } from './realm-options.ts';
import { loadPythonAssets } from '@fwa/python';
import type { PythonAssets } from '@fwa/python';
import { realmMessage } from '@fwa/ports';
import type { RealmMessageBody } from '@fwa/ports';
import { compileQuickJs } from '@fwa/wasm-tools';
import { WorkspaceFs } from '@fwa/workspace-host';
import { openNodeBlockStore } from '@fwa/workspace-host/node';
import { programStripper, serveRealm } from '@fwa/workspace-host/realm';

function send(id: number, body: RealmMessageBody): void {
  process.stdout.write(`${realmMessage.encode({ id, body })}\n`);
}

function refuse(detail: string): never {
  send(0, { kind: 'Fault', detail });
  process.exit(1);
}

/** What a runtime supplies to the realm that runs on it. */
export interface RealmRuntime {
  /**
   * S6: the realm establishes its own containment, or it does not start. This
   * returns what the process could do that section 11 forbids, or nothing when
   * it is contained.
   */
  readonly uncontained: (database: string) => Promise<Option<string>>;
  /** Whatever this runtime needs done before the Python interpreter is loaded. */
  readonly beforePython: () => void;
  /**
   * Reads into `buffer` what has come on standard input and was not read
   * yet, without waiting: the number of bytes, 0 when nothing is there. Used
   * while a program runs synchronously, so that a kill sent meanwhile stops it
   * (7.1). None on a runtime where such a read could wait.
   */
  readonly readInputNow: Option<(buffer: Uint8Array) => number>;
}

/** What one read of standard input takes at most while a program runs. */
const READ_WAITING_BYTES = 64 * 1024;

function now(): Millis {
  const value = Date.now();
  if (Millis.is(value)) return value;
  throw new Error('the clock is before 1970');
}

async function main(runtime: RealmRuntime): Promise<void> {
  const parsed = parseJson(realmOptions, process.argv[2] ?? '');
  if (!parsed.ok) refuse(`options: ${parsed.error.path}: expected ${parsed.error.expected}`);
  const options = parsed.value;
  const recovery = process.argv[3] === undefined ? undefined : parseJson(realmRecovery, process.argv[3]);
  if (recovery && !recovery.ok) refuse('invalid workspace recovery options');
  const fault = await runtime.uncontained(options.database);
  if (fault.kind === 'Some') refuse(`containment: ${fault.value}`);

  const sitePackages = wire.workspacePath.read(options.sitePackages, 'sitePackages');
  const workspaceMount = wire.workspacePath.read(options.workspaceMount, 'workspaceMount');
  if (!sitePackages.ok || !workspaceMount.ok) refuse('options: the mount paths are not workspace paths');

  // Held until this process ends, however it ends: its starter ends a realm it finds still holding it (K1).
  const lock = holdRealmLock(options.database);
  if (!lock.ok) refuse(`another realm still holds the workspace database: ${lock.holder}`);
  // On EOF, keep ownership through SQLite's final WAL cleanup. Recovery
  // also works after SIGKILL, when no exit handler runs.
  let store: ReturnType<typeof openNodeBlockStore> | undefined;
  process.once('exit', () => {
    store?.close();
    lock.lock.close();
  });

  // Its size, not its bytes: the database may be larger than memory, or than one read can hold.
  const file = lstatSync(options.database, { throwIfNoEntry: false });
  if (file && !file.isFile()) refuse('invalid workspace database');
  const existed = Boolean(file?.size);
  if (!existed && recovery) refuse('the session workspace database is missing or empty');
  // Two conversations can start in the same millisecond on different workers.
  const generation = randomUUID();
  let counter = 0;
  store = openNodeBlockStore(options.database);
  const fsOptions = {
    store,
    now,
    newLayerId: (): LayerId => {
      const text = `L${generation}-${(counter++).toString(36)}`;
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
  let base: Option<LayerId> = none;
  let database: 'Created' | 'Opened';
  if (existed) {
    fs = WorkspaceFs.open(fsOptions);
    const expected = recovery?.value;
    if (expected?.kind === 'Shared') {
      // A shared snapshot moves the stable tree id to a new writable layer.
      // The first row now describes the sealed snapshot, not the live tree.
      const tree = fs.layers().find(layer => layer.id === expected.root);
      if (!tree || tree.sealed) refuse('shared workspace tree missing or sealed');
      root = tree.id;
    } else {
      ({ root, base } = fs.privateRoot(expected?.kind === 'Match' ? expected.root : undefined));
    }
    database = 'Opened';
  } else {
    const created = WorkspaceFs.create(fsOptions);
    fs = created.fs;
    root = created.root;
    database = 'Created';
  }

  const quickjs = await compileQuickJs(readFileSync(options.quickjsWasm));
  let python: Option<PythonAssets> = none;
  if (options.python.kind === 'Pyodide') {
    runtime.beforePython();
    const assets = await loadPythonAssets({
      wasm: readFileSync(options.python.wasm),
      stdlib: readFileSync(options.python.stdlib),
      lock: readFileSync(options.python.lock),
    });
    if (!assets.ok) refuse(`the Python interpreter could not be loaded: ${assets.error.kind}`);
    python = some(assets.value);
  }

  // Read and checked now, so a binary that is not the pinned one stops the realm before any program runs (S8).
  // Each is compiled when it is first run: the memory ceiling of that run is part of the compiled module.
  const wasiTools = new Map<string, Uint8Array>();
  for (const tool of options.wasiTools) {
    if (wasiTools.has(tool.name)) refuse(`options: the tool ${tool.name} is named twice`);
    const bytes = readFileSync(tool.wasm);
    const actual = sha256Hex(bytes);
    if (actual !== tool.sha256) refuse(`the tool ${tool.name} is not the pinned binary: expected sha256 ${tool.sha256}, found ${actual}`);
    wasiTools.set(tool.name, bytes);
  }

  // The compiler's source is some megabytes and most sessions never index: it is read when first asked for.
  let compilerSource: Option<string> = none;
  const typescript = options.typescript;
  const typescriptCompiler: Option<() => string> =
    typescript.kind === 'NoTypeScript'
      ? none
      : some(() => {
          if (compilerSource.kind === 'Some') return compilerSource.value;
          const source = readFileSync(typescript.source, 'utf8');
          compilerSource = some(source);
          return source;
        });
  // The checker asks for library files by name; only the ones the realm was given are answered.
  const libraryFiles = new Map(typescript.kind === 'Compiler' ? typescript.libraries.map((path) => [basename(path), path] as const) : []);
  const typescriptLibrary: Option<(fileName: string) => Option<string>> =
    typescript.kind === 'NoTypeScript'
      ? none
      : some((fileName) => {
          const path = libraryFiles.get(fileName);
          return path === undefined ? none : some(readFileSync(path, 'utf8'));
        });

  // Set once the stream is read: what is read while a program runs goes through the same framing.
  let split: (chunk: Buffer) => void = () => undefined;
  const readInputNow = runtime.readInputNow;
  const buffer = Buffer.alloc(READ_WAITING_BYTES);
  const receive = serveRealm({
    fs,
    quickjs: some(quickjs),
    python,
    sitePackages: sitePackages.value,
    workspaceMount: workspaceMount.value,
    typescriptCompiler,
    typescriptLibrary,
    wasiTools,
    stripTypes: programStripper(stripTypeScriptTypes),
    stackBytes: options.stackBytes,
    send,
    end: () => process.exit(1),
    readWaiting:
      readInputNow.kind === 'None'
        ? none
        : some(() => {
            for (;;) {
              const count = readInputNow.value(buffer);
              if (count === 0) return;
              // Copied: the framing keeps what does not end a line, and the buffer is read into again.
              split(Buffer.from(buffer.subarray(0, count)));
            }
          }),
  });

  send(0, { kind: 'Ready', root, base, database });

  split = onLines(
    process.stdin,
    receive,
    // Crash-only (K1): when the agent goes away the realm is simply gone too. Committed data is in the database.
    () => process.exit(0),
  );
}

/** Runs the realm on the given runtime. Whatever stops it from starting is told to the agent as a refusal. */
export function startRealm(runtime: RealmRuntime): void {
  main(runtime).catch((cause: unknown) => refuse(cause instanceof Error ? cause.message : 'the realm could not start'));
}
