// What a workspace realm does once it is open, on every host (7.3): it answers
// the agent's requests against the filesystem and the executors. The host
// around it differs: a child process reading lines on Node and Deno, a Worker
// on the sandbox origin in the browser. Nothing here reads a file, a clock
// other than the host's, or the network.

import { octetPayload } from '@fwa/core';
import type { Option, WorkspacePath } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import type { PythonAssets } from '@fwa/python';
import { realmRequest } from '@fwa/ports';
import type { RealmMessageBody, RealmRequest } from '@fwa/ports';
import type { WasmModule } from '@fwa/wasm-tools';
import { ProcessRunner } from './process-runner.ts';
import type { ProcessRunnerOptions } from './process-runner.ts';
import { unpackWheel } from './wheels.ts';
import { handleGit } from './git.ts';
import { handleNpm } from './npm.ts';
import type { WorkspaceFs } from '../fs/workspace-fs.ts';

export interface RealmServeOptions {
  readonly fs: WorkspaceFs;
  /** Absent where the realm cannot run WebAssembly (a component under wasmtime). */
  readonly quickjs: Option<WasmModule>;
  readonly python: Option<PythonAssets>;
  /** The WASI tools `run_command` may run, by command name. The host has checked each against its pin (S8). */
  readonly wasiTools: ReadonlyMap<string, Uint8Array>;
  /** Where termination can leave files locked, abandon this realm at the WASI wall limit. */
  readonly onWasiTimeout?: (() => never) | undefined;
  readonly sitePackages: WorkspacePath;
  readonly workspaceMount: WorkspacePath;
  readonly typescriptCompiler: Option<() => string>;
  readonly typescriptLibrary: Option<(fileName: string) => Option<string>>;
  readonly stripTypes: ProcessRunnerOptions['stripTypes'];
  readonly stackBytes: number;
  /** Sends one message to the agent. Request 0 is the realm itself. */
  readonly send: (id: number, body: RealmMessageBody) => void;
  /** Ends the realm at once, as a kill would: what was not committed is gone (K1). Nothing is handled after it. */
  readonly end: () => void;
  /**
   * Reads, without waiting, what the agent has sent that the realm has not
   * read yet, and passes each whole request to the function `serveRealm`
   * returned, as if it had come the usual way. It is called while a program
   * runs synchronously, so that a kill sent meanwhile stops the program (7.1).
   * None where the channel cannot be read without giving up the thread (a
   * Worker's messages): there a kill is read once the program has ended.
   */
  readonly readWaiting: Option<() => void>;
}

/**
 * Makes the type remover a program needs from one that removes the types of a
 * whole module, keeping every character's position.
 */
export function programStripper(strip: (source: string) => string): ProcessRunnerOptions['stripTypes'] {
  return (code) => {
    // A program is the body of an async function, so `return` and `await` are legal at its top level.
    // It is wrapped to be parsed as one, and stripping keeps every character's position, so the wrapper is cut off again.
    const head = 'async function program() {\n';
    const tail = '\n}';
    try {
      const stripped = strip(`${head}${code}${tail}`);
      return { ok: true, code: stripped.slice(head.length, stripped.length - tail.length) };
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : 'the code could not be parsed' };
    }
  };
}

/** Returns the handler for each request the agent sends, as its encoded text. */
export function serveRealm(options: RealmServeOptions): (line: string) => void {
  const { fs } = options;
  // A typed refusal leaves the realm usable. An exception can leave
  // uncommitted writes behind, so retire the whole generation before
  // reporting it. Some hosts only finish closing after this turn.
  let ended = false;
  const send = (id: number, body: RealmMessageBody): void => {
    if (!ended) options.send(id, body);
  };
  const crash = (id: number, cause: unknown): void => {
    if (ended) return;
    ended = true;
    runner.retire();
    try {
      options.send(id, { kind: 'Fault', detail: cause instanceof Error ? cause.message : 'the realm failed' });
    } finally {
      options.end();
    }
  };
  const sitePackages = options.sitePackages;
  /** The request each running program belongs to, so its host calls carry that request's id. */
  const requestOf = new Map<string, number>();
  /** Whether a running program is reading the channel through `readWaiting`. */
  let reading = false;
  /** What was read then, to be handled once that program has given up the thread, in the order it came. */
  const deferred: string[] = [];
  const readWaiting = options.readWaiting;
  const hearKills = (): void => {
    if (readWaiting.kind === 'None' || reading) return;
    reading = true;
    try {
      readWaiting.value();
    } finally {
      reading = false;
    }
  };
  const runner = new ProcessRunner({
    fs,
    quickjs: options.quickjs,
    python: options.python,
    wasiTools: options.wasiTools,
    onWasiTimeout: options.onWasiTimeout,
    sitePackages,
    workspaceMount: options.workspaceMount,
    typescriptCompiler: options.typescriptCompiler,
    typescriptLibrary: options.typescriptLibrary,
    stripTypes: options.stripTypes,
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
    hearKills,
  });

  const handle = (request: RealmRequest): void => {
    const body = request.body;
    switch (body.kind) {
      case 'Fs':
        send(request.id, { kind: 'FsDone', reply: fs.handle(body.request) });
        return;
      case 'StageEnvironment':
        send(request.id, { kind: 'FsDone', reply: fs.stageEnvironment(body.batch, body.action, body.pieces.map(piece => ({
          path: piece.path, offset: piece.offset, bytes: piece.content.bytes, end: piece.end,
        }))) });
        return;
      case 'ApplyEnvironmentCopies':
      case 'ApplyEnvironmentRanges':
      case 'ApplyEnvironment':
        send(request.id, { kind: 'FsDone', reply: fs.applyEnvironment(body.layer, body.root, body.before, body.edits, body.executables, body.batch, body.reuse,
          body.kind === 'ApplyEnvironment' ? [] : body.ranges, body.kind === 'ApplyEnvironmentCopies' ? body.copies : []) });
        return;
      case 'FinishSharedImport':
        send(request.id, { kind: 'SharedImportDone', sealed: fs.finishSharedImport(body.tree, body.id, body.action) });
        return;
      case 'LookupSharedRewind':
        send(request.id, { kind: 'SharedRewindStatus', undone: fs.lookupSharedRewind(body.key) });
        return;
      case 'SharedTree': {
        const done = fs.handleShared(body.request);
        send(request.id, { kind: 'SharedTreeDone', reply: done.reply, undone: done.undone });
        return;
      }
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
          (cause: unknown) => crash(request.id, cause),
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
        // In a turn of its own: unpacking waits on the inflater between files, and no program may run on the half-written layer then.
        runner.inTurn(() => unpackWheel(fs, sitePackages, { layer: body.layer, fileName: body.fileName, sha256: body.sha256, target: body.target, wheel: body.wheel.bytes, record: body.record })).then(
          (reply) => send(request.id, { kind: 'WheelDone', reply }),
          (cause: unknown) => crash(request.id, cause),
        );
        return;
      case 'Git':
        send(request.id, { kind: 'GitDone', reply: handleGit(fs, body.request) });
        return;
      case 'Npm':
        // In a turn of its own: placing a package waits on the decompressor before its files are written, and
        // no program may run on the half-written layer then. A refusal is a reply; an exception is a bug, and
        // may have left part of a package written and not committed. Crash-only (K1), as for git.
        runner.inTurn(() => handleNpm(fs, body.request)).then(
          (reply) => send(request.id, { kind: 'NpmDone', reply }),
          (cause: unknown) => crash(request.id, cause),
        );
        return;
      // The host's own requests (design 16, X2). One that cannot be done throws, which is answered as a fault.
      case 'StageMounts':
        fs.stageMounts(body.mounts);
        send(request.id, { kind: 'Done' });
        return;
      case 'StageFiles':
        fs.stageFiles(body.pieces.map((piece) => ({ path: piece.path, offset: piece.offset, bytes: piece.content.bytes, end: piece.end })));
        send(request.id, { kind: 'Done' });
        return;
      case 'CommitMounts':
        fs.commitMounts();
        send(request.id, { kind: 'Done' });
        return;
      case 'MountOverlays':
        send(request.id, { kind: 'Overlays', paths: fs.mountOverlays(body.mounts, body.limit) });
        return;
    }
  };

  const receive = (line: string): void => {
    if (ended) return;
    if (reading) {
      // A program is running: nothing it could see changes under it. A kill is acted on now; it is also
      // handled again in its place, so that it still reaches a program asked for before it and not yet started.
      // Only a line that names a kill is parsed now: others can be large (a wheel), and are parsed when handled.
      const kill = line.includes('"Kill"') ? parseJson(realmRequest, line) : undefined;
      if (kill !== undefined && kill.ok && kill.value.body.kind === 'Kill') runner.kill(kill.value.body.execution);
      // A microtask runs once the program has given up the thread, before anything else is read.
      if (deferred.length === 0) queueMicrotask(() => deferred.splice(0).forEach(receive));
      deferred.push(line);
      return;
    }
    const request = parseJson(realmRequest, line);
    if (!request.ok) {
      crash(0, new Error(`request: ${request.error.path}: expected ${request.error.expected}`));
      return;
    }
    try {
      handle(request.value);
    } catch (cause) {
      crash(request.value.id, cause);
    }
  };
  return receive;
}
