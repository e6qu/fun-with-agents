// The workspace realm on Node and Deno (7.3, section 11): a child process that
// owns the workspace database and runs the executors. It is started under the
// runtime's permission model with no network, no child processes and write
// access to its database directory only. It checks that itself before doing
// anything, and refuses to start otherwise (S6).
//
// This module is what both runtimes share. What each does differently, the
// containment check above all, comes in as a `RealmRuntime` from the entry
// module the realm was started with: `realm-node.ts` or `realm-deno.ts`.

import { existsSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import process from 'node:process';
import { LayerId, Millis, none, octetPayload, sha256Hex, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { onLines } from './lines.ts';
import { realmOptions } from './realm-options.ts';
import { loadPythonAssets } from '@fwa/python';
import type { PythonAssets } from '@fwa/python';
import { realmMessage, realmRequest } from '@fwa/runtime';
import type { RealmMessageBody, RealmRequest } from '@fwa/runtime';
import { compileQuickJs } from '@fwa/wasm-tools';
import { WorkspaceFs } from '@fwa/workspace-host';
import { openNodeBlockStore } from '@fwa/workspace-host/node';
import { ProcessRunner } from '@fwa/workspace-host/process';
import { unpackWheel } from '@fwa/workspace-host/wheels';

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
}

function now(): Millis {
  const value = Date.now();
  if (Millis.is(value)) return value;
  throw new Error('the clock is before 1970');
}

async function main(runtime: RealmRuntime): Promise<void> {
  const parsed = parseJson(realmOptions, process.argv[2] ?? '');
  if (!parsed.ok) refuse(`options: ${parsed.error.path}: expected ${parsed.error.expected}`);
  const options = parsed.value;
  const fault = await runtime.uncontained(options.database);
  if (fault.kind === 'Some') refuse(`containment: ${fault.value}`);

  const sitePackages = wire.workspacePath.read(options.sitePackages, 'sitePackages');
  const workspaceMount = wire.workspacePath.read(options.workspaceMount, 'workspaceMount');
  if (!sitePackages.ok || !workspaceMount.ok) refuse('options: the mount paths are not workspace paths');

  const existed = existsSync(options.database) && readFileSync(options.database).length > 0;
  let counter = 0;
  const fsOptions = {
    store: openNodeBlockStore(options.database),
    now,
    newLayerId: (): LayerId => {
      const text = `L${Date.now().toString(36)}-${(counter++).toString(36)}`;
      if (LayerId.is(text)) return text;
      throw new Error('could not form a layer id');
    },
    pageCacheBytes: options.pageCacheBytes,
    maxFileBytes: options.maxFileBytes,
    maxLayerDepth: options.maxLayerDepth,
  };
  let fs: WorkspaceFs;
  let root: LayerId;
  let database: 'Created' | 'Opened';
  if (existed) {
    fs = WorkspaceFs.open(fsOptions);
    const first = fs.layers()[0];
    if (first === undefined) refuse('the workspace database has no layers');
    root = first.id;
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

  /** The request each running program belongs to, so its host calls carry that request's id. */
  const requestOf = new Map<string, number>();
  const runner = new ProcessRunner({
    fs,
    quickjs,
    python,
    sitePackages: sitePackages.value,
    workspaceMount: workspaceMount.value,
    typescriptCompiler,
    wasiTools,
    stripTypes: (code) => {
      // A program is the body of an async function, so `return` and `await` are legal at its top level.
      // It is wrapped to be parsed as one, and stripping keeps every character's position, so the wrapper is cut off again.
      const head = 'async function program() {\n';
      const tail = '\n}';
      try {
        const stripped = stripTypeScriptTypes(`${head}${code}${tail}`);
        return { ok: true, code: stripped.slice(head.length, stripped.length - tail.length) };
      } catch (cause) {
        return { ok: false, message: cause instanceof Error ? cause.message : 'the code could not be parsed' };
      }
    },
    now: () => Date.now(),
    after: (delayMs, fire) => {
      const handle = setTimeout(fire, delayMs);
      return () => clearTimeout(handle);
    },
    started: (execution) => {
      const id = requestOf.get(execution);
      if (id !== undefined) send(id, { kind: 'Started' });
    },
    hostCall: (execution, index, tool, args) => {
      const id = requestOf.get(execution);
      if (id !== undefined) send(id, { kind: 'HostCall', index, tool, args });
    },
    stackBytes: options.stackBytes,
  });

  const handle = (request: RealmRequest): void => {
    const body = request.body;
    switch (body.kind) {
      case 'Fs':
        send(request.id, { kind: 'FsDone', reply: fs.handle(body.request) });
        return;
      case 'Exec': {
        const execution = body.request.execution;
        requestOf.set(execution, request.id);
        runner.run(body.request, body.prelude).then(
          (done) => {
            requestOf.delete(execution);
            send(request.id, {
              kind: 'ProcessDone',
              end: done.end,
              stdout: octetPayload(done.stdout),
              stderr: octetPayload(done.stderr),
              value: done.value.kind === 'Some' ? { kind: 'Returned', json: done.value.value } : { kind: 'NoValue' },
              changes: done.changes,
            });
          },
          (cause: unknown) => {
            requestOf.delete(execution);
            send(request.id, { kind: 'Fault', detail: cause instanceof Error ? cause.message : 'the process runner failed' });
          },
        );
        return;
      }
      case 'HostReturn':
        runner.hostReturn(body.execution, body.index, body.order, body.result);
        send(request.id, { kind: 'Done' });
        return;
      case 'Kill':
        runner.kill(body.execution);
        send(request.id, { kind: 'Done' });
        return;
      case 'ReplaceMounts':
        fs.replaceMounts(
          body.mounts.map((mount) => ({
            path: mount.path,
            directories: mount.directories,
            files: mount.files.map((file) => ({ path: file.path, bytes: file.content.bytes })),
          })),
        );
        send(request.id, { kind: 'Done' });
        return;
      case 'MountOverlays':
        send(request.id, { kind: 'Overlays', paths: fs.mountOverlays(body.mounts, body.limit) });
        return;
      case 'InstallWheel':
        unpackWheel(fs, sitePackages.value, { layer: body.layer, fileName: body.fileName, sha256: body.sha256, wheel: body.wheel.bytes }).then(
          (reply) => send(request.id, { kind: 'WheelDone', reply }),
          (cause: unknown) => send(request.id, { kind: 'Fault', detail: cause instanceof Error ? cause.message : 'the wheel could not be unpacked' }),
        );
        return;
    }
  };

  send(0, { kind: 'Ready', root, database });

  onLines(
    process.stdin,
    (line) => {
      const request = parseJson(realmRequest, line);
      if (!request.ok) {
        send(0, { kind: 'Fault', detail: `request: ${request.error.path}: expected ${request.error.expected}` });
        return;
      }
      try {
        handle(request.value);
      } catch (cause) {
        send(request.value.id, { kind: 'Fault', detail: cause instanceof Error ? cause.message : 'the realm failed' });
      }
    },
    // Crash-only (K1): when the agent goes away the realm is simply gone too. Committed data is in the database.
    () => process.exit(0),
  );
}

/** Runs the realm on the given runtime. Whatever stops it from starting is told to the agent as a refusal. */
export function startRealm(runtime: RealmRuntime): void {
  main(runtime).catch((cause: unknown) => refuse(cause instanceof Error ? cause.message : 'the realm could not start'));
}
