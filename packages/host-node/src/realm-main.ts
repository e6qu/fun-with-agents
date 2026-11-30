// The workspace realm on Node (7.3, section 11): a child process that owns the
// workspace database and runs the executors. It is started under Node's
// permission model with no network, no child processes, no workers and write
// access to its database directory only, and with an empty environment. It
// checks all of that itself before doing anything, and refuses to start
// otherwise (S6).

import { constants as fsConstants, existsSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import process from 'node:process';
import { LayerId, Millis, none, octetPayload, some } from '@fwa/core';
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

/** S6: the realm establishes its own containment, or it does not start. */
function checkContainment(database: string): void {
  const permission = process.permission;
  if (permission === undefined) refuse('containment: the permission model is not enabled');
  const forbidden: readonly (readonly [string, string])[] = [
    ['net', 'network access'],
    ['child', 'starting processes'],
    ['worker', 'starting worker threads'],
    ['addon', 'loading native addons'],
    ['wasi', 'WASI'],
  ];
  for (const [scope, what] of forbidden) {
    if (permission.has(scope)) refuse(`containment: ${what} is allowed`);
  }
  if (permission.has('fs.write', '/')) refuse('containment: the whole filesystem is writable');
  if (!permission.has('fs.write', database)) refuse('containment: the workspace database is not writable');
  const visible = Object.keys(process.env);
  if (visible.length > 0) refuse(`containment: the environment is not empty (${visible.length} variables)`);
}

function now(): Millis {
  const value = Date.now();
  if (Millis.is(value)) return value;
  throw new Error('the clock is before 1970');
}

/**
 * Pyodide's Emscripten runtime, seeing Node, sets up a Node filesystem backend
 * the realm never mounts, and reads the file-open flags for it through
 * `process.binding`, an internal the permission model rightly blocks. The same
 * constants are public as `fs.constants`; this hands it those and nothing else.
 */
function provideFsConstants(): void {
  Object.defineProperty(process, 'binding', {
    configurable: true,
    value: (name: string): { readonly fs: typeof fsConstants } => {
      if (name === 'constants') return { fs: fsConstants };
      throw new Error(`process.binding("${name}") is not available in the workspace realm`);
    },
  });
}

async function main(): Promise<void> {
  const parsed = parseJson(realmOptions, process.argv[2] ?? '');
  if (!parsed.ok) refuse(`options: ${parsed.error.path}: expected ${parsed.error.expected}`);
  const options = parsed.value;
  checkContainment(options.database);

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
    provideFsConstants();
    const assets = await loadPythonAssets({
      wasm: readFileSync(options.python.wasm),
      stdlib: readFileSync(options.python.stdlib),
      lock: readFileSync(options.python.lock),
    });
    if (!assets.ok) refuse(`the Python interpreter could not be loaded: ${assets.error.kind}`);
    python = some(assets.value);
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

main().catch((cause: unknown) => refuse(cause instanceof Error ? cause.message : 'the realm could not start'));
