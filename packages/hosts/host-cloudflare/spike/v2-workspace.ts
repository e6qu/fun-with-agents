// The workspace Worker of the V2 spike: QuickJS and the workspace filesystem in
// one Durable Object. See `v2-quickjs-fs.ts`, which runs it twice: as an
// ordinary Durable Object, and as a facet loaded with no outbound network.
//
// The sandboxed program reaches files through synchronous host calls, which go
// straight to the filesystem on the object's SQLite storage.

import { DurableObject } from 'cloudflare:workers';
import { connect } from 'cloudflare:sockets';
import { WorkspacePath, utf8Decode, utf8Encode } from '@fwa/core';
import type { SyncFs, SyncFsResult } from '@fwa/core';
import { QuickJs, wasmModuleFrom } from '@fwa/wasm-tools';
import type { HostCallReply } from '@fwa/wasm-tools';
import quickjsWasm from './quickjs.wasm';
import { openWorkspace } from './do-workspace.ts';
import type { ObjectNamespace } from './platform-types.ts';

const FILE_MODE = 0o644;
const DIRECTORY_MODE = 0o755;

/** What the program does: writes files, reads them back, lists them, then computes. */
const PROGRAM = `
const call = (name, value) => JSON.parse(__hostCallSync(name, JSON.stringify(value)));
const { files, bytes, sieve } = PARAMETERS;
call('mkdir', { path: '/data' });
let written = 0;
for (let i = 0; i < files; i++) {
  const text = String(i).padStart(8, '0').repeat(bytes / 8);
  call('write', { path: '/data/f' + i + '.txt', text });
  written += text.length;
}
let read = 0;
let wrong = 0;
for (let i = 0; i < files; i++) {
  const text = call('read', { path: '/data/f' + i + '.txt' });
  read += text.length;
  if (text.length !== bytes || !text.startsWith(String(i).padStart(8, '0'))) wrong += 1;
}
const listed = call('list', { path: '/data' }).length;
const composite = new Uint8Array(sieve + 1);
let primes = 0;
for (let n = 2; n <= sieve; n++) {
  if (composite[n] === 1) continue;
  primes += 1;
  for (let m = n * 2; m <= sieve; m += n) composite[m] = 1;
}
({ written, read, wrong, listed, primes });
`;

function fileCalls(fs: SyncFs): (name: string, argsJson: string) => HostCallReply {
  const path = (value: unknown): WorkspacePath => {
    const parsed = WorkspacePath.parse(typeof value === 'string' ? value : '');
    if (!parsed.ok) throw new Error(`not a workspace path: ${String(value)}`);
    return parsed.value;
  };
  const must = <T>(result: SyncFsResult<T>): T => {
    if (!result.ok) throw new Error(result.error.kind);
    return result.value;
  };
  const text = (value: unknown): string => {
    if (typeof value !== 'string') throw new Error('expected text');
    return value;
  };
  const calls: { readonly [name: string]: (args: { readonly [key: string]: unknown }) => unknown } = {
    mkdir: (args) => {
      must(fs.makeDirectory(path(args['path']), DIRECTORY_MODE));
      return true;
    },
    write: (args) => {
      const at = path(args['path']);
      if (!fs.stat(at).ok) must(fs.create(at, FILE_MODE));
      const bytes = utf8Encode(text(args['text']));
      must(fs.write(at, 0, bytes));
      must(fs.truncate(at, bytes.length));
      return bytes.length;
    },
    read: (args) => {
      const at = path(args['path']);
      const decoded = utf8Decode(must(fs.read(at, 0, must(fs.stat(at)).size)));
      if (decoded.kind !== 'Text') throw new Error('not text');
      return decoded.text;
    },
    list: (args) => must(fs.list(path(args['path']))).map((entry) => entry.path),
  };
  return (name, argsJson) => {
    try {
      const call = calls[name];
      if (call === undefined) return { kind: 'Threw', message: `no such call: ${name}` };
      return { kind: 'Returned', json: JSON.stringify(call(JSON.parse(argsJson) as { readonly [key: string]: unknown })) };
    } catch (cause) {
      return { kind: 'Threw', message: cause instanceof Error ? cause.message : String(cause) };
    }
  };
}

async function refused(attempt: () => Promise<unknown>): Promise<string> {
  try {
    await attempt();
    return 'REACHED';
  } catch (cause) {
    return `refused: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
}

export class Workspace extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const number = (name: string): number => Number(url.searchParams.get(name));
    switch (url.pathname) {
      case '/run': {
        const started = Date.now();
        const { fs, root } = openWorkspace(this.ctx.storage);
        const view = fs.view(root);
        const parameters = { files: number('files'), bytes: number('bytes'), sieve: number('sieve') };
        const engine = QuickJs.instantiate(
          wasmModuleFrom(quickjsWasm),
          { memoryBytes: number('memory'), stackBytes: 256 * 1024 },
          {
            shouldInterrupt: () => 'Continue',
            callSync: fileCalls(view),
            callAsync: () => undefined,
            log: () => undefined,
            nowMs: () => 0,
            random: () => 0,
          },
        );
        const outcome = engine.evalScript(`const PARAMETERS = ${JSON.stringify(parameters)};${PROGRAM}`, 'program.js');
        const report = {
          outcome,
          engineHeapBytes: engine.memoryUsedBytes(),
          engineWasmMemoryBytes: engine.wasmMemoryBytes(),
          pageCache: fs.cacheStats(),
          msBeforeCommit: Date.now() - started,
          databaseBytes: 0,
          ms: 0,
        };
        engine.dispose();
        fs.commit();
        report.databaseBytes = this.ctx.storage.sql.databaseSize;
        report.ms = Date.now() - started;
        return Response.json(report);
      }
      case '/files': {
        // A second request, after the object may have been restarted: what is in the database now.
        const { fs, root } = openWorkspace(this.ctx.storage);
        const data = WorkspacePath.parse('/data');
        if (!data.ok) throw new Error('unreachable');
        const listed = fs.view(root).list(data.value);
        return Response.json({ files: listed.ok ? listed.value.length : -1 });
      }
      case '/outbound': {
        // Every way this Worker could open a connection, aimed at a server on this machine.
        const port = number('port');
        return Response.json({
          fetch: await refused(() => fetch(`http://127.0.0.1:${port}/from-fetch`).then((response) => response.text())),
          socket: await refused(() => connect({ hostname: '127.0.0.1', port }).opened),
        });
      }
      case '/spin': {
        // Uses the processor without stopping, to see whether anything ends it.
        const turns = number('turns');
        let sum = 0;
        for (let turn = 0; turn < turns; turn++) sum = (sum + turn * turn) % 1_000_003;
        return Response.json({ turns, sum });
      }
      case '/allocate': {
        // Holds memory it has written to, to see whether anything ends an isolate that grows past a limit.
        const held: Uint8Array[] = [];
        for (let block = 0; block < number('mib'); block++) held.push(new Uint8Array(1024 * 1024).fill(1));
        return Response.json({ heldMib: held.length });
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
