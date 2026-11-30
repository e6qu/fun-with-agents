// The workspace Worker of the V10 spike: the pinned Python interpreter in a
// Durable Object, started from a WebAssembly module the platform compiled when
// the Worker was loaded, with `/workspace` and `site-packages` on the object's
// SQLite. See `v10-pyodide.ts`, which runs it.

import { DurableObject } from 'cloudflare:workers';
import { connect } from 'cloudflare:sockets';
import { Count, Sha256, WorkspacePath, utf8Decode } from '@fwa/core';
import type { SyncFs } from '@fwa/core';
import { installWheel, parsePyodideLock, runPython } from '@fwa/python';
import type { PythonAssets } from '@fwa/python';
import { wasmModuleFrom } from '@fwa/wasm-tools';
import { subtreeFs } from '@fwa/workspace-core';
import interpreterWasm from './pyodide.asm.wasm';
import stdlibZip from './python_stdlib.zip';
import lockJson from './pyodide-lock.json.bin';
import { libraries } from './numpy.libraries.js';
import { openWorkspace } from './do-workspace.ts';
import { runWithCompiledLibraries } from './v10-compiled.ts';
import type { ObjectNamespace } from './platform-types.ts';

const DIRECTORY_MODE = 0o755;

function bytesOf(module: unknown, name: string): Uint8Array {
  if (module instanceof ArrayBuffer) return new Uint8Array(module);
  throw new Error(`${name} did not load as bytes`);
}

/**
 * `PythonAssets` is made only by `loadPythonAssets`, which checks the pinned
 * hashes and then compiles the interpreter from its bytes. Here the platform
 * compiled it already, and compiling from bytes at run time is what this host
 * does not allow, so the spike builds the value itself. The driver checks the
 * hashes of the files before it hands them to the runtime. A real host needs
 * a second way into that type; this cast stands in for it.
 */
function assets(): PythonAssets {
  const lockText = lockFileText();
  const lock = parsePyodideLock(lockText);
  if (!lock.ok) throw new Error('the lock file is malformed');
  const checked = { module: wasmModuleFrom(interpreterWasm), stdlib: bytesOf(stdlibZip, 'the standard library'), lockText, lock: lock.value };
  return checked as unknown as PythonAssets;
}

function lockFileText(): string {
  const lockText = utf8Decode(bytesOf(lockJson, 'the lock file'));
  if (lockText.kind !== 'Text') throw new Error('the lock file is not text');
  return lockText.text;
}

function count(value: number, name: string): Count {
  const parsed = Count.parse(value);
  if (!parsed.ok) throw new Error(`${name} is not a count: ${value}`);
  return parsed.value;
}

function directory(fs: SyncFs, text: string): WorkspacePath {
  const path = WorkspacePath.parse(text);
  if (!path.ok) throw new Error(`not a workspace path: ${text}`);
  if (!fs.stat(path.value).ok) {
    const made = fs.makeDirectory(path.value, DIRECTORY_MODE);
    if (!made.ok) throw new Error(`could not make ${text}: ${made.error.kind}`);
  }
  return path.value;
}

/**
 * A stand-in for what the interpreter's loader expects of a browser. It is not
 * part of the design and the spike's report counts it: the loader, as
 * released and as this repository's runner calls it, does not start in this
 * runtime without it. It resolves the files it might read against the global
 * `location`, which a Worker does not have. It then reads none of them: the
 * runner supplies the interpreter and the standard library itself.
 */
function installStandIn(): void {
  if (Reflect.get(globalThis, 'location') === undefined) Reflect.set(globalThis, 'location', new URL('https://workspace.invalid/'));
}

async function attempt(run: () => unknown): Promise<string> {
  try {
    await run();
    return 'allowed';
  } catch (cause) {
    return `refused: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
}

async function refused(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'REACHED';
  } catch (cause) {
    return `refused: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
}

/** The smallest WebAssembly module: the header and nothing else. */
const EMPTY_MODULE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

export class Workspace extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const number = (name: string): number => Number(url.searchParams.get(name));
    switch (url.pathname) {
      case '/probe': {
        // What this runtime lets a Worker do at run time. The platform is documented to refuse all four.
        const webAssembly = Reflect.get(globalThis, 'WebAssembly') as { compile: (bytes: Uint8Array) => Promise<unknown>; Module: new (bytes: Uint8Array) => unknown };
        return Response.json({
          compileWasmFromBytes: await attempt(() => webAssembly.compile(EMPTY_MODULE)),
          newWasmModuleFromBytes: await attempt(() => new webAssembly.Module(EMPTY_MODULE)),
          functionFromText: await attempt(() => new Function('return 1')()),
          evalText: await attempt(() => (0, eval)('1')),
          // The one way to wrap a JavaScript function for a WebAssembly table without compiling a module.
          wasmFunctionConstructor: typeof Reflect.get(webAssembly, 'Function'),
          // What the interpreter's loader looks at to decide where it is running.
          globals: Object.fromEntries(['process', 'Deno', 'window', 'importScripts', 'WorkerGlobalScope', 'navigator', 'location'].map((name) => [name, typeof Reflect.get(globalThis, name)])),
        });
      }
      case '/python': {
        const started = Date.now();
        if (url.searchParams.get('standIn') === 'yes') installStandIn();
        const { fs, root } = openWorkspace(this.ctx.storage);
        const view = fs.view(root);
        const workspace = directory(view, '/workspace');
        directory(view, '/.agent');
        const sitePackages = directory(view, '/.agent/site-packages');
        const run = await runPython({
          assets: assets(),
          workspace: subtreeFs(view, workspace),
          sitePackages: subtreeFs(view, sitePackages),
          code: await request.text(),
          cwd: WorkspacePath.root,
          limits: { wallMs: count(number('wall'), 'wall'), memoryBytes: count(number('memory'), 'memory'), outputBytes: count(1024 * 1024, 'output') },
          nowMs: () => Date.now(),
        });
        fs.commit();
        const text = (bytes: Uint8Array): string => {
          const decoded = utf8Decode(bytes);
          return decoded.kind === 'Text' ? decoded.text : `[${bytes.length} bytes]`;
        };
        return Response.json({
          end: run.end,
          stdout: text(run.stdout),
          stderr: text(run.stderr),
          usage: run.usage,
          pageCache: fs.cacheStats(),
          databaseBytes: this.ctx.storage.sql.databaseSize,
          ms: Date.now() - started,
        });
      }
      case '/install': {
        // Unpacks a wheel into `site-packages`, as the host-side install tool would (S10).
        const started = Date.now();
        const { fs, root } = openWorkspace(this.ctx.storage);
        const view = fs.view(root);
        directory(view, '/.agent');
        const sitePackages = directory(view, '/.agent/site-packages');
        const sha256 = url.searchParams.get('sha256') ?? '';
        if (!Sha256.is(sha256)) return new Response('which hash?', { status: 400 });
        const installed = await installWheel({ wheel: new Uint8Array(await request.arrayBuffer()), sha256, target: subtreeFs(view, sitePackages) });
        fs.commit();
        return Response.json({ installed, ms: Date.now() - started, databaseBytes: this.ctx.storage.sql.databaseSize });
      }
      case '/compiled': {
        // A program run with the package's compiled libraries taken from modules compiled at load, or with none.
        installStandIn();
        const { fs, root } = openWorkspace(this.ctx.storage);
        const view = fs.view(root);
        directory(view, '/.agent');
        const sitePackages = directory(view, '/.agent/site-packages');
        const run = await runWithCompiledLibraries({
          interpreter: interpreterWasm,
          stdlib: bytesOf(stdlibZip, 'the standard library'),
          lockText: lockFileText(),
          sitePackages: subtreeFs(view, sitePackages),
          libraries: url.searchParams.get('libraries') === 'yes' ? libraries : [],
          resolve: url.searchParams.get('resolve') === 'all' ? 'All' : 'LibraryOnly',
          code: await request.text(),
        });
        return Response.json(run);
      }
      case '/outbound': {
        const port = number('port');
        return Response.json({
          fetch: await refused(() => fetch(`http://127.0.0.1:${port}/from-fetch`).then((response) => response.text())),
          socket: await refused(() => connect({ hostname: '127.0.0.1', port }).opened),
        });
      }
      default:
        return new Response('not found', { status: 404 });
    }
  }
}

export default {
  async fetch(request: Request, env: { readonly WORKSPACE: ObjectNamespace }): Promise<Response> {
    const object = new URL(request.url).searchParams.get('object');
    if (object === null) return new Response('which object?', { status: 400 });
    return env.WORKSPACE.get(env.WORKSPACE.idFromName(object)).fetch(request);
  },
};
