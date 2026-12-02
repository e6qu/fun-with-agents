// Spike for assumption V2 (section 15): "QuickJS plus the filesystem fits the
// Cloudflare size, CPU and memory budgets."
// Run with: node packages/hosts/host-cloudflare/spike/v2-quickjs-fs.ts
//
// What it does, on the local `workerd` runtime, in two forms: the workspace as
// an ordinary Durable Object, and as a facet loaded with no outbound network
// (section 7.3), which is the form the design names.
// 1. Size: the workspace Worker's bundle and `quickjs.wasm`, raw and gzipped.
// 2. A program in QuickJS writes files through synchronous host calls into the
//    filesystem on the object's SQLite, more than the page cache holds, reads
//    them back and lists them. A second program only computes.
// 3. For each, the time the request took, the processor time the whole
//    runtime used, and the runtime's resident memory.
// 4. Whether the workspace can open a connection, and what the files look
//    like after the runtime is killed and started again.
// 5. Whether local `workerd` ends an isolate that passes a limit.
//
// What it cannot show: the platform's own accounting. The processor time and
// memory here are those of the whole `workerd` process, measured from outside;
// the platform counts per isolate and per request, on other hardware. Local
// `workerd` enforces neither the script size limit nor the 128 MB isolate
// limit, as step 5 shows.
//
// Result on workerd 1.20261129.1 (numbers from one run on a shared machine):
//   size: workspace Worker 71,907 bytes raw, 23,270 gzipped; quickjs.wasm
//     591,337 raw, 250,424 gzipped; together 273,694 gzipped, 2.6% of 10 MB.
//   Both forms ran the same programs with the same results:
//     200 files of 64 KiB written, read back and listed through synchronous
//       host calls: about 560 ms of request and of processor time; engine wasm
//       memory 1.5 MiB; page cache at its 8 MiB limit; database 12.7 MiB.
//     a sieve to 5,000,000 in QuickJS: 1.1 to 1.7 s of processor time, engine
//       heap 4.9 MiB, engine wasm memory 6.1 MiB.
//     first request, which loads the Worker and instantiates QuickJS: 26 to 36 ms.
//   The whole runtime's resident memory went from 67 MiB before any request
//     to 143 MiB after the ordinary object's three runs, and to 185 MiB after
//     the facet's three more. That is several isolates and their databases,
//     so it bounds the workspace isolate from far above and says little more.
//   outbound: the ordinary object reached the driver's server by fetch and by
//     socket; the facet was refused both ("This worker is not permitted to
//     access the internet via global functions like fetch()") and nothing arrived.
//   after a kill and restart both forms still listed their 200 files.
//   limits: an isolate held 300 MiB and was not ended; a loop that used 5.9 s
//     of processor time was not ended when the loader was given a limit of
//     50 ms. (Run once with 3,000,000,000 turns: 36 s of processor time, the
//     same outcome.) So local workerd tells nothing about what the platform
//     does at its limits.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleWorker, compatibilityDate, facetEntry, gzippedBytes, mib, processUsage, scratchDirectory, serve } from './workerd.ts';
import type { Running } from './workerd.ts';

const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));
const directory = scratchDirectory('v2');
mkdirSync(join(directory, 'objects-plain'));
mkdirSync(join(directory, 'objects-outer'));

const quickjs = readFileSync(here('../../../sandbox/wasm-tools/dist/quickjs.wasm'));
const workspace = await bundleWorker(here('./v2-workspace.ts'), ['./quickjs.wasm']);
const outer = await bundleWorker(here('./facet-host.ts'), []);
const facet = facetEntry([{ name: 'quickjs.wasm', kind: 'wasm' }], []);
writeFileSync(join(directory, 'quickjs.wasm'), quickjs);
writeFileSync(join(directory, 'worker.js'), workspace);
writeFileSync(join(directory, 'facet-host.js'), outer);
writeFileSync(join(directory, 'outer.js'), facet.entry);

const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "plain", worker = .plain),
    (name = "outer", worker = .outer),
    (name = "objects-plain", disk = (path = "objects-plain", writable = true)),
    (name = "objects-outer", disk = (path = "objects-outer", writable = true)),
    # Outbound connections reach this machine only, where the driver listens: no request leaves it.
    (name = "internet", network = (allow = ["local"])),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:0", http = (), service = "plain"),
    (name = "facet", address = "127.0.0.1:0", http = (), service = "outer"),
  ],
);
const plain :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
    (name = "quickjs.wasm", wasm = embed "quickjs.wasm"),
  ],
  compatibilityDate = "${compatibilityDate()}",
  durableObjectNamespaces = [ (className = "Workspace", uniqueKey = "fwa-spike-v2-plain", enableSql = true) ],
  durableObjectStorage = (localDisk = "objects-plain"),
  bindings = [ (name = "WORKSPACE", durableObjectNamespace = "Workspace") ],
);
const outer :Workerd.Worker = (
  modules = [
    ${facet.configModules},
  ],
  compatibilityDate = "${compatibilityDate()}",
  compatibilityFlags = ["experimental"],
  durableObjectNamespaces = [ (className = "Host", uniqueKey = "fwa-spike-v2-outer", enableSql = true) ],
  durableObjectStorage = (localDisk = "objects-outer"),
  bindings = [
    (name = "HOST", durableObjectNamespace = "Host"),
    (name = "LOADER", workerLoader = ()),
  ],
);
`;

// 1. Size.
console.log('size');
const line = (name: string, bytes: Uint8Array): void => console.log(`  ${name.padEnd(46)} ${String(bytes.length).padStart(9)} bytes raw ${String(gzippedBytes(bytes)).padStart(9)} gzipped`);
line('workspace Worker (filesystem, QuickJS binding)', workspace);
line('quickjs.wasm', quickjs);
line('outer Worker of the facet form', outer);
const total = gzippedBytes(workspace) + gzippedBytes(quickjs);
console.log(`  workspace code without Python: ${total} bytes gzipped, ${((total / (10 * 1024 * 1024)) * 100).toFixed(1)}% of the 10 MB budget (3.8)`);

// A server on this machine that outbound attempts are aimed at. It counts what arrives.
let arrived = 0;
const target = createServer((_request, response) => {
  arrived += 1;
  response.end('reached');
});
await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
const targetPort = (target.address() as AddressInfo).port;

let runtime: Running = await serve(directory, config, ['http', 'facet']);
const pid = (): number => {
  const id = runtime.process.pid;
  if (id === undefined) throw new Error('the runtime has no process id');
  return id;
};

interface Measured {
  readonly body: unknown;
  readonly wallMs: number;
  readonly cpuMs: number;
  readonly residentBytes: number;
  readonly peakResidentBytes: number;
}

async function measured(form: string, path: string): Promise<Measured> {
  const before = processUsage(pid());
  const started = performance.now();
  const response = await fetch(`${runtime.origins[form]}${path}`);
  const text = await response.text();
  const wallMs = Math.round(performance.now() - started);
  if (!response.ok) throw new Error(`${form} ${path}: ${response.status} ${text}\n${runtime.errors()}`);
  const after = processUsage(pid());
  return { body: JSON.parse(text), wallMs, cpuMs: after.cpuMs - before.cpuMs, residentBytes: after.residentBytes, peakResidentBytes: after.peakResidentBytes };
}

const MEMORY = 64 * 1024 * 1024;
const show = (label: string, result: Measured): void => {
  const body = result.body as { outcome: unknown; engineHeapBytes: number; engineWasmMemoryBytes: number; pageCache: { highWaterBytes: number }; databaseBytes: number; ms: number };
  console.log(`  ${label}`);
  console.log(`    result ${JSON.stringify(body.outcome)}`);
  console.log(
    `    request ${result.wallMs} ms, runtime processor time ${result.cpuMs} ms, engine heap ${mib(body.engineHeapBytes)}, engine wasm memory ${mib(body.engineWasmMemoryBytes)}, page cache high water ${mib(body.pageCache.highWaterBytes)}, database ${mib(body.databaseBytes)}`,
  );
  console.log(`    runtime resident memory after: ${mib(result.residentBytes)} (peak so far ${mib(result.peakResidentBytes)})`);
};

for (const form of ['http', 'facet']) {
  console.log(form === 'http' ? 'as an ordinary Durable Object' : 'as a facet loaded with no outbound network');
  console.log(`  runtime resident memory before the first request: ${mib(processUsage(pid()).residentBytes)}`);
  // 2 and 3.
  show('first request (loads the Worker): 4 files of 1 KiB', await measured(form, `/run?object=a&files=4&bytes=1024&sieve=1000&memory=${MEMORY}`));
  show('200 files of 64 KiB (12.5 MiB through an 8 MiB page cache)', await measured(form, `/run?object=b&files=200&bytes=65536&sieve=1000&memory=${MEMORY}`));
  show('a sieve to 5,000,000, no files', await measured(form, `/run?object=c&files=0&bytes=8&sieve=5000000&memory=${MEMORY}`));
  // 4.
  const before = arrived;
  const outbound = await measured(form, `/outbound?object=a&port=${targetPort}`);
  console.log(`  outbound attempts: ${JSON.stringify(outbound.body)}; requests that arrived: ${arrived - before}`);
}

// 5. Limits. Only the facet form can be given one, by the loader.
console.log('limits in local workerd');
const big = await measured('facet', '/allocate?object=d&mib=300');
console.log(`  an isolate holding 300 MiB: ${JSON.stringify(big.body)}, runtime resident memory ${mib(big.residentBytes)}`);
const spin = async (label: string, path: string): Promise<void> => {
  const before = processUsage(pid());
  const started = performance.now();
  const response = await fetch(`${runtime.origins['facet']}${path}`);
  const text = (await response.text()).slice(0, 200);
  console.log(`  ${label}: status ${response.status} after ${Math.round(performance.now() - started)} ms, runtime processor time ${processUsage(pid()).cpuMs - before.cpuMs} ms: ${text}`);
};
await spin('500,000,000 turns of a loop, no limit asked for', '/spin?object=e&turns=500000000');
await spin('the same, loaded with a limit of 50 ms of processor time', '/spin?object=f&turns=500000000&cpuMs=50');

// 4, continued: what a kill leaves.
await runtime.kill();
runtime = await serve(directory, config, ['http', 'facet']);
console.log('after SIGKILL and a restart on the same disk');
for (const form of ['http', 'facet']) {
  const files = await measured(form, '/files?object=b');
  console.log(`  ${form === 'http' ? 'ordinary object' : 'facet'}: ${JSON.stringify(files.body)}`);
}
await runtime.kill();
target.close();
console.log(`(files are in ${directory})`);
process.exit(0);
