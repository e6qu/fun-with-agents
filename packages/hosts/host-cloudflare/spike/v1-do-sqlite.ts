// Spike for assumption V1 (section 15): "Durable Object SQLite is synchronous
// and usable from sandboxed file calls."
// Run with: node packages/hosts/host-cloudflare/spike/v1-do-sqlite.ts
//
// What it does, on the local `workerd` runtime:
// 1. Runs every case of the workspace conformance suite inside a Durable
//    Object, against a `BlockStore` on that object's `ctx.storage.sql`
//    (`do-store.ts`). The cases are synchronous, so they only run if the
//    storage is.
// 2. Kills the runtime with SIGKILL while writes stand in five different
//    states, starts it again on the same disk, and reports which survived.
//    This is where the storage differs from the `BlockStore` contract.
//
// What it cannot show: anything about the platform's replicated storage, its
// latency, or its limits on database size and rows per statement. Local
// storage is one SQLite file per object on this machine.
//
// Result on workerd 1.20261129.1:
//   conformance inside a Durable Object: 38 of 38 cases passed
//   after SIGKILL and a restart on the same disk:
//     a write whose request had been answered:                            kept
//     a write followed by a wait, nothing else called:                    kept
//     a write inside an open asynchronous transaction, then a wait:       lost
//     a write made while such a transaction is open, outside its closure: kept
//     a write after which the object never gave control back:             lost
//
// So the storage is synchronous and the filesystem runs on it unchanged. What
// does not carry over is `commit`: there is no call for it, and statements
// become durable whenever the object waits. A program that waits between its
// first write and `commit` (a host call, a Python start) can leave part of
// its writes behind after a crash. Only statements made inside the closure of
// an asynchronous transaction are held back, and a synchronous caller cannot
// be inside one. That is a question for the design, not something this spike
// settles.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleWorker, compatibilityDate, scratchDirectory, serve } from './workerd.ts';

const directory = scratchDirectory('v1');
mkdirSync(join(directory, 'objects'));
writeFileSync(join(directory, 'worker.js'), await bundleWorker(fileURLToPath(new URL('./v1-worker.ts', import.meta.url)), []));

const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "objects", disk = (path = "objects", writable = true)),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:0", http = (), service = "main") ],
);
const worker :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "worker.js") ],
  compatibilityDate = "${compatibilityDate()}",
  durableObjectNamespaces = [ (className = "Workspace", uniqueKey = "fwa-spike-v1", enableSql = true) ],
  durableObjectStorage = (localDisk = "objects"),
  bindings = [ (name = "WORKSPACE", durableObjectNamespace = "Workspace") ],
);
`;

interface CaseResult {
  readonly name: string;
  readonly passed: boolean;
  readonly error?: string;
  readonly ms?: number;
}

let runtime = await serve(directory, config);
const json = async (path: string): Promise<unknown> => {
  const response = await fetch(`${runtime.origin}${path}`);
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}\n${runtime.errors()}`);
  return response.json();
};

// 1. The conformance suite.
const names = await json('/cases');
if (!Array.isArray(names)) throw new Error('no list of cases');
const failed: CaseResult[] = [];
let totalMs = 0;
for (let index = 0; index < names.length; index++) {
  const result = (await json(`/case?object=case-${index}&index=${index}`)) as CaseResult;
  totalMs += result.ms ?? 0;
  if (!result.passed) failed.push(result);
}
console.log(`conformance inside a Durable Object: ${names.length - failed.length} of ${names.length} cases passed (${totalMs} ms inside the objects)`);
for (const result of failed) console.log(`  FAILED ${result.name}\n    ${(result.error ?? '').split('\n').slice(0, 4).join('\n    ')}`);

// 2. What a kill leaves. Each write is in an object of its own.
const start = (path: string): void => {
  // These requests never answer: the runtime is killed under them.
  fetch(`${runtime.origin}${path}`).catch(() => undefined);
};
await fetch(`${runtime.origin}/write?object=answered&label=answered`).then((response) => response.text());
start('/write-then-wait?object=waiting&label=waiting');
start('/write-in-transaction-then-wait?object=transaction&label=transaction');
start('/write-beside-open-transaction-then-wait?object=beside&label=beside');
await new Promise((resolve) => setTimeout(resolve, 1_000));
start('/write-then-spin?object=spinning&label=spinning');
await new Promise((resolve) => setTimeout(resolve, 1_000));
await runtime.kill();

runtime = await serve(directory, config);
const kept = async (object: string): Promise<string> => (JSON.stringify(await json(`/marks?object=${object}`)) === '[]' ? 'lost' : 'kept');
console.log('after SIGKILL and a restart on the same disk:');
console.log(`  a write whose request had been answered:                          ${await kept('answered')}`);
console.log(`  a write followed by a wait, nothing else called:                  ${await kept('waiting')}`);
console.log(`  a write inside an open asynchronous transaction, then a wait:     ${await kept('transaction')}`);
console.log(`  a write made while such a transaction is open, outside its closure: ${await kept('beside')}`);
console.log(`  a write after which the object never gave control back:           ${await kept('spinning')}`);
await runtime.kill();
console.log(`(files are in ${directory})`);
process.exit(failed.length === 0 ? 0 : 1);
