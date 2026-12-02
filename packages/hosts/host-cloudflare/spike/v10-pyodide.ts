// Spike for assumption V10 (section 15): "On Cloudflare, a Durable Object
// facet with outbound disabled can run Pyodide and declared compiled packages
// from precompiled modules, within 10 MB, 128 MB and the startup limit."
// Run with: node packages/hosts/host-cloudflare/spike/v10-pyodide.ts
//
// What it does, on the local `workerd` runtime, with the workspace as an
// ordinary Durable Object and as a facet loaded with no outbound network:
// 1. Size: everything the workspace Worker would hold, raw and gzipped.
// 2. What the runtime lets a Worker compile or evaluate at run time.
// 3. Python programs through this repository's own runner (`runPython`), with
//    the interpreter handed over as a module the runtime compiled at load, and
//    `/workspace` and `site-packages` on the object's SQLite.
// 4. A compiled package (numpy, as the pinned release publishes it): first as
//    files in `site-packages`, which is how every other host loads it; then
//    with its compiled libraries as modules of the Worker (`v10-compiled.ts`).
// 5. Whether the workspace can open a connection.
//
// Result on workerd 1.20261129.1 (numbers from one run on a shared machine).
// Both forms gave the same results throughout.
//
// Confirmed by running:
//   The runtime refuses to compile WebAssembly from bytes and to evaluate text
//     at run time, as the platform is documented to. It has no
//     `WebAssembly.Function`.
//   The interpreter starts from the module compiled at load and runs programs
//     through this repository's runner, with `/workspace` and `site-packages`
//     on the object's SQLite: files written by one run are read by a later
//     one; the memory ceiling ends a program that asks for 200 MiB under 112.
//     In the facet form nothing left the isolate: fetch and socket were both
//     refused and nothing arrived at the driver's server.
//   That needed three things the repository does not have today:
//     1. the workspace Worker loaded with `no_nodejs_compat`. With Node's
//        `process` present the interpreter's loader takes the Worker for Node
//        ("The process.binding method is not implemented").
//     2. a global `location`. Without one the loader, as released and as the
//        runner calls it, ends with "ReferenceError: location is not defined".
//        The spike sets a stand-in; the loader then reads nothing through it.
//     3. a way to make `PythonAssets` from a module that is already compiled.
//        `loadPythonAssets` compiles from bytes, which this runtime refuses.
//   A compiled package does not load the way it loads on the other hosts.
//     Unpacking the wheel into `site-packages` works (415 files, 0.6 to 1.8 s),
//     but `import numpy` ends with "could not load dynamic lib ...
//     CompileError: WebAssembly.Module(): Wasm code generation disallowed by
//     embedder": Python opens the library's file and the glue compiles it.
//   With numpy's 13 libraries as modules of the Worker, registered with the
//     glue before the program runs:
//     - linked the way Python's own loading links, it fails. After linking the
//       library the glue resolves every symbol still open anywhere, among them
//       the interpreter's own references to functions written in JavaScript
//       (the first was `_emscripten_glBindVertexArray`), and it wraps each of
//       those for the table by compiling a small module at run time.
//     - linked against the interpreter only (the glue's `allowUndefined`
//       flag), it works: numpy 2.4.6 imports in about 0.5 s and its linear
//       algebra, transform and random modules gave right answers. None of the
//       13 libraries takes the address of a function written in JavaScript
//       (checked by reading their import sections); a library that does would
//       be left with an unresolved address.
//     The runner has no such step. The spike starts the interpreter itself
//     for these runs, without the runner's limits.
//
// Measured:
//   size, gzipped: workspace Worker with the interpreter's glue 287,068;
//     pyodide.asm.wasm 3,593,128; python_stdlib.zip 2,503,691; lock file
//     25,492; quickjs.wasm 250,424. Together 6,659,803, 63.5% of 10 MB before
//     any package. numpy's 13 libraries add 1,572,434 as modules: 78.5%. The
//     whole wheel inside the Worker instead: 91.7%.
//   the runtime listened 0.3 to 0.6 s after it was started.
//   each run starts a new interpreter (D11): ready after 1.25 to 1.55 s, about
//     the same in processor time. The first run in an isolate cost 2.8 s of
//     processor time in the ordinary form.
//   interpreter memory 30.0 MiB at start, 43.3 MiB after importing numpy and
//     multiplying two 400 by 400 matrices, 84.8 MiB holding 60 MiB of bytes.
//   the whole runtime's resident memory was 196 to 300 MiB before the first
//     request and at most about 445 MiB. That is every isolate, the compiled
//     modules and two databases, so it says nothing about one isolate.
//
// What cannot be established without the platform:
//   128 MB: local workerd does not end an isolate at any size (see the V2
//     spike), and it does not report what one isolate holds. The interpreter's
//     own memory is known (above); the rest of the isolate (the glue, the
//     standard library's 2.5 MB held as bytes and copied into the interpreter,
//     the 8 MiB page cache, the compiled code of a 9.6 MB module) is not.
//   the startup limit: local workerd does not enforce one. The workspace
//     Worker does nothing at the top level, and the interpreter is started
//     inside a request, so the 1.3 s it costs is request time, not startup
//     time. How long the platform takes to make a 9.6 MB precompiled module
//     ready, and whether it counts that as startup, is not visible here.
//   the 10 MB limit itself: local workerd loads any size.
//   whether the platform's facets, and its Worker loader, accept WebAssembly
//     modules of this size, and at what price in start time.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashBytes, ok } from '@fwa/core';
import { PYODIDE_PINS } from '@fwa/python';
import { extractZipEntry, readZipDirectory } from '../../../sandbox/python/src/install/zip.ts';
import { bundleWorker, compatibilityDate, facetEntry, gzippedBytes, mib, processUsage, scratchDirectory, serve } from './workerd.ts';
import type { FacetModule } from './workerd.ts';

const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));
// The interpreter's files are the ones the Python package depends on.
const release = dirname(createRequire(here('../../../sandbox/python/src/runtime/interpreter.ts')).resolve('pyodide/package.json'));
const directory = scratchDirectory('v10');
mkdirSync(join(directory, 'objects-plain'));
mkdirSync(join(directory, 'objects-outer'));

const interpreter = readFileSync(join(release, 'pyodide.asm.wasm'));
const stdlib = readFileSync(join(release, 'python_stdlib.zip'));
const lock = readFileSync(join(release, 'pyodide-lock.json'));
// The Worker cannot check these itself without the bytes of the interpreter, so they are checked here (S8).
for (const [name, bytes, pin] of [
  ['pyodide.asm.wasm', interpreter, PYODIDE_PINS.wasm],
  ['python_stdlib.zip', stdlib, PYODIDE_PINS.stdlib],
  ['pyodide-lock.json', lock, PYODIDE_PINS.lock],
] as const) {
  if (hashBytes(bytes) !== pin) throw new Error(`${name} is not the pinned file`);
}

// A compiled package the release publishes (the wheels are not in the npm package; this one was fetched beforehand).
const numpyEntry = (JSON.parse(lock.toString('utf8')) as { packages: { numpy: { file_name: string; sha256: string } } }).packages.numpy;
const numpy = readFileSync(join('/opt/toolchains/pyodide-cache', `v${PYODIDE_PINS.version}`, numpyEntry.file_name));
const numpySha256 = numpyEntry.sha256;
if (hashBytes(numpy) !== numpySha256) throw new Error('the numpy wheel is not the one the lock file names');

// Its compiled libraries, each of which becomes a module of the Worker that the runtime compiles at load.
const entries = readZipDirectory(numpy);
if (!entries.ok) throw new Error('the numpy wheel is not a readable archive');
const compiled: { readonly path: string; readonly file: string; readonly bytes: Uint8Array }[] = [];
for (const entry of entries.value) {
  if (entry.kind !== 'File' || !entry.name.endsWith('.so')) continue;
  const pieces: Uint8Array[] = [];
  const extracted = await extractZipEntry(numpy, entry, (piece) => {
    pieces.push(piece.slice());
    return ok(true);
  });
  if (!extracted.ok) throw new Error(`could not extract ${entry.name}`);
  compiled.push({ path: entry.name, file: `lib${compiled.length}.wasm`, bytes: Buffer.concat(pieces) });
}
const librariesModule = `${compiled.map((library, index) => `import l${index} from './${library.file}';`).join('\n')}
export const libraries = [${compiled.map((library, index) => `{ path: ${JSON.stringify(library.path)}, module: l${index} }`).join(', ')}];
`;

const MODULES = ['./pyodide.asm.wasm', './python_stdlib.zip', './pyodide-lock.json.bin', './numpy.libraries.js'];
const workspace = await bundleWorker(here('./v10-workspace.ts'), MODULES);
const outer = await bundleWorker(here('./facet-host.ts'), []);
// At this compatibility date a Worker has Node's `process` global unless it says otherwise. The
// interpreter's loader takes a Worker that has one for Node, and then asks it for things only
// Node has. The workspace has no use for Node's interfaces, so it is loaded without them.
const WORKSPACE_FLAGS = ['no_nodejs_compat'];
const facet = facetEntry(
  [
    { name: 'pyodide.asm.wasm', kind: 'wasm' },
    { name: 'python_stdlib.zip', kind: 'data' },
    { name: 'pyodide-lock.json.bin', kind: 'data' },
    { name: 'numpy.libraries.js', kind: 'esModule' },
    ...compiled.map((library): FacetModule => ({ name: library.file, kind: 'wasm' })),
  ],
  WORKSPACE_FLAGS,
);
writeFileSync(join(directory, 'pyodide.asm.wasm'), interpreter);
writeFileSync(join(directory, 'python_stdlib.zip'), stdlib);
writeFileSync(join(directory, 'pyodide-lock.json.bin'), lock);
writeFileSync(join(directory, 'numpy.libraries.js'), librariesModule);
for (const library of compiled) writeFileSync(join(directory, library.file), library.bytes);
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
    (name = "pyodide.asm.wasm", wasm = embed "pyodide.asm.wasm"),
    (name = "python_stdlib.zip", data = embed "python_stdlib.zip"),
    (name = "pyodide-lock.json.bin", data = embed "pyodide-lock.json.bin"),
    (name = "numpy.libraries.js", esModule = embed "numpy.libraries.js"),
    ${compiled.map((library) => `(name = "${library.file}", wasm = embed "${library.file}")`).join(',\n    ')},
  ],
  compatibilityDate = "${compatibilityDate()}",
  compatibilityFlags = ${JSON.stringify(WORKSPACE_FLAGS)},
  durableObjectNamespaces = [ (className = "Workspace", uniqueKey = "fwa-spike-v10-plain", enableSql = true) ],
  durableObjectStorage = (localDisk = "objects-plain"),
  bindings = [ (name = "WORKSPACE", durableObjectNamespace = "Workspace") ],
);
const outer :Workerd.Worker = (
  modules = [
    ${facet.configModules},
  ],
  compatibilityDate = "${compatibilityDate()}",
  compatibilityFlags = ["experimental"],
  durableObjectNamespaces = [ (className = "Host", uniqueKey = "fwa-spike-v10-outer", enableSql = true) ],
  durableObjectStorage = (localDisk = "objects-outer"),
  bindings = [
    (name = "HOST", durableObjectNamespace = "Host"),
    (name = "LOADER", workerLoader = ()),
  ],
);
`;

// 1. Size.
console.log('size');
let total = 0;
const line = (name: string, bytes: Uint8Array): void => {
  const gzipped = gzippedBytes(bytes);
  total += gzipped;
  console.log(`  ${name.padEnd(58)} ${String(bytes.length).padStart(9)} bytes raw ${String(gzipped).padStart(9)} gzipped`);
};
line('workspace Worker (filesystem, runner, the interpreter glue)', workspace);
line('pyodide.asm.wasm', interpreter);
line('python_stdlib.zip', stdlib);
line('pyodide-lock.json', lock);
line('quickjs.wasm (the other executor, not loaded here)', readFileSync(here('../../../sandbox/wasm-tools/dist/quickjs.wasm')));
console.log(`  together: ${total} bytes gzipped, ${((total / (10 * 1024 * 1024)) * 100).toFixed(1)}% of the 10 MB budget (3.8), before any declared package`);

// A compiled package can be in the Worker in two ways. As files, it is unpacked into the object's storage and costs
// the Worker nothing. From precompiled modules, its libraries are modules of the Worker and count against its size;
// the rest of the package can still be files in storage.
const libraryBytes = compiled.reduce((sum, library) => sum + library.bytes.length, 0);
const libraryGzipped = compiled.reduce((sum, library) => sum + gzippedBytes(library.bytes), 0);
console.log(`  numpy, a declared compiled package: wheel ${numpy.length} bytes as published; its ${compiled.length} compiled libraries ${libraryBytes} bytes raw ${libraryGzipped} gzipped`);
console.log(`  with numpy's libraries as modules: ${total + libraryGzipped} bytes gzipped, ${(((total + libraryGzipped) / (10 * 1024 * 1024)) * 100).toFixed(1)}% of the budget; with the whole wheel in the Worker: ${total + numpy.length} bytes, ${(((total + numpy.length) / (10 * 1024 * 1024)) * 100).toFixed(1)}%`);

let arrived = 0;
const target = createServer((_request, response) => {
  arrived += 1;
  response.end('reached');
});
await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
const targetPort = (target.address() as AddressInfo).port;

const startedServing = performance.now();
const runtime = await serve(directory, config, ['http', 'facet']);
console.log(`the runtime was listening ${Math.round(performance.now() - startedServing)} ms after it was started (it compiles the plain form's modules first)`);
const pid = (): number => {
  const id = runtime.process.pid;
  if (id === undefined) throw new Error('the runtime has no process id');
  return id;
};

const MEMORY = 112 * 1024 * 1024; // the workspace isolate's whole heap budget (3.8)
const WALL = 60_000;

async function python(form: string, object: string, label: string, code: string, memory = MEMORY, standIn = 'yes'): Promise<void> {
  const before = processUsage(pid());
  const started = performance.now();
  const response = await fetch(`${runtime.origins[form]}/python?object=${object}&memory=${memory}&wall=${WALL}&standIn=${standIn}`, { method: 'POST', body: code });
  const text = await response.text();
  const wallMs = Math.round(performance.now() - started);
  const after = processUsage(pid());
  console.log(`  ${label}`);
  if (!response.ok) {
    console.log(`    FAILED: status ${response.status}: ${text.slice(0, 600)}\n    ${runtime.errors().slice(-1200)}`);
    return;
  }
  const body = JSON.parse(text) as { end: unknown; stdout: string; stderr: string; usage: { memoryBytes: number; startMs: number; totalMs: number }; databaseBytes: number };
  console.log(`    end ${JSON.stringify(body.end)} stdout ${JSON.stringify(body.stdout.slice(0, 300))}${body.stderr === '' ? '' : ` stderr ${JSON.stringify(body.stderr.slice(-600))}`}`);
  console.log(
    `    request ${wallMs} ms, runtime processor time ${after.cpuMs - before.cpuMs} ms; interpreter ready after ${body.usage.startMs} ms, done after ${body.usage.totalMs} ms; interpreter memory ${mib(body.usage.memoryBytes)}; database ${mib(body.databaseBytes)}; runtime resident memory ${mib(after.residentBytes)}`,
  );
}

async function withLibraries(form: string, object: string, label: string, libraries: 'yes' | 'no', resolve: 'all' | 'library', code: string): Promise<void> {
  const before = processUsage(pid());
  const started = performance.now();
  const response = await fetch(`${runtime.origins[form]}/compiled?object=${object}&libraries=${libraries}&resolve=${resolve}`, { method: 'POST', body: code });
  const text = await response.text();
  const wallMs = Math.round(performance.now() - started);
  const after = processUsage(pid());
  console.log(`  ${label}`);
  if (!response.ok) {
    console.log(`    FAILED: status ${response.status}: ${text.slice(0, 600)}\n    ${runtime.errors().slice(-1200)}`);
    return;
  }
  const body = JSON.parse(text) as { stdout: string; stderr: string; error: string; startMs: number; librariesMs: number; totalMs: number; memoryBytes: number };
  console.log(`    stdout ${JSON.stringify(body.stdout.slice(0, 400))}${body.error === '' ? '' : ` error ${JSON.stringify(body.error.slice(0, 1100))}`}${body.stderr === '' ? '' : ` stderr ${JSON.stringify(body.stderr.slice(-400))}`}`);
  console.log(
    `    request ${wallMs} ms, runtime processor time ${after.cpuMs - before.cpuMs} ms; interpreter ready after ${body.startMs} ms, libraries registered in ${body.librariesMs} ms, done after ${body.totalMs} ms; interpreter memory ${mib(body.memoryBytes)}; runtime resident memory ${mib(after.residentBytes)}`,
  );
}

const USES_NUMPY = `import time
started = time.time()
import numpy, numpy.linalg, numpy.fft, numpy.random
imported = round((time.time() - started) * 1000)
a = numpy.arange(12, dtype=numpy.float64).reshape(3, 4)
print(numpy.__version__, int(a.sum()), round(float(numpy.linalg.det(numpy.eye(3) * 2)), 6))
print(numpy.fft.fft(numpy.ones(4)).real.tolist(), numpy.random.default_rng(7).integers(0, 100, 3).tolist())
b = numpy.ones((400, 400))
print(int((b @ b).sum()), 'import took', imported, 'ms')`;

for (const form of ['http', 'facet']) {
  console.log(form === 'http' ? 'as an ordinary Durable Object' : 'as a facet loaded with no outbound network');
  console.log(`  runtime resident memory before the first request: ${mib(processUsage(pid()).residentBytes)}`);
  // 2.
  const probe = await fetch(`${runtime.origins[form]}/probe?object=a`);
  console.log(`  at run time: ${await probe.text()}`);
  // 3.
  // Object `bare` is an isolate of its own in the plain form; in the facet form it shares the loaded Worker, so it goes first.
  await python(form, 'bare', 'the loader as released, nothing added', 'print(1)', MEMORY, 'no');
  await python(form, 'a', 'first run with a stand-in for the global `location`', 'import sys\nprint(sys.version)');
  await python(form, 'a', 'second run, same isolate, new interpreter (D11)', 'print(6 * 7)');
  await python(
    form,
    'a',
    'writes 40 files of 64 KiB under /workspace and reads them back',
    `import os
os.makedirs('data', exist_ok=True)
for i in range(40):
    with open(f'data/f{i}.bin', 'wb') as f:
        f.write(bytes([i]) * 65536)
total = 0
for name in sorted(os.listdir('data')):
    with open(os.path.join('data', name), 'rb') as f:
        total += len(f.read())
print(os.getcwd(), len(os.listdir('data')), total)`,
  );
  await python(form, 'a', 'a later run sees those files', "import os\nprint(len(os.listdir('/workspace/data')), os.path.getsize('/workspace/data/f7.bin'))");
  await python(form, 'a', 'standard library modules and a loop of 3,000,000 turns', 'import json, re, decimal, datetime, collections, zlib, hashlib, math\nprint(sum(i * i for i in range(3_000_000)) % 1_000_003, hashlib.sha256(b"x").hexdigest()[:8])');
  await python(form, 'a', 'holds 60 MiB under a ceiling of 112 MiB', 'x = bytearray(60 * 1024 * 1024)\nprint(len(x))');
  await python(form, 'a', 'asks for 200 MiB under a ceiling of 112 MiB', 'x = bytearray(200 * 1024 * 1024)\nprint(len(x))');
  // 4. A compiled package, installed the way every other host installs it: as files in site-packages.
  const installed = await fetch(`${runtime.origins[form]}/install?object=a&sha256=${numpySha256}`, { method: 'POST', body: numpy });
  console.log(`  numpy unpacked into site-packages: ${(await installed.text()).slice(0, 300)}`);
  await python(form, 'a', 'imports numpy from those files', 'import numpy\nprint(numpy.arange(10).sum())');
  // 4, continued. The same package with its compiled libraries taken from the Worker's own modules. The runner cannot do
  // this, so `v10-compiled.ts` starts the interpreter itself; the first line shows that start alone behaves as the runner's.
  await withLibraries(form, 'a', 'the bare start used below, no libraries registered: the same import fails the same way', 'no', 'all', 'import numpy');
  await withLibraries(form, 'a', `numpy with its ${compiled.length} libraries registered from modules compiled at load, linked the way Python's own loading links`, 'yes', 'all', USES_NUMPY);
  await withLibraries(form, 'a', 'the same, each library linked against the interpreter only (the glue\'s `allowUndefined`)', 'yes', 'library', USES_NUMPY);
  // 5.
  const before = arrived;
  const outbound = await fetch(`${runtime.origins[form]}/outbound?object=a&port=${targetPort}`);
  console.log(`  outbound attempts: ${await outbound.text()}; requests that arrived: ${arrived - before}`);
}

await runtime.kill();
target.close();
console.log(`(files are in ${directory})`);
process.exit(0);
