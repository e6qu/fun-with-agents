// Building the Cloudflare host (Node-side): the agent's Worker, which carries
// the workspace Worker it loads as its facet and the web client's page, the
// egress Worker, and the static assets the page loads (`web-client.ts`). Nothing
// here deploys anything or contacts a Cloudflare service; `workerd-config.ts`
// runs what is built in local `workerd`.
//
// The platform compiles no WebAssembly at run time (V10), so every binary is
// a module of the Worker that the platform compiles when it loads it: QuickJS,
// the interpreter, amaro's type remover, and the compiled libraries of the
// Python packages the deployment is built with. Each is checked here against
// its pin before it becomes a module (S8), since the Worker has no bytes to
// hash. The set of compiled packages is fixed here (owner's decision of
// 2026-12-01): `install` of any other compiled package is refused.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { hashBytes, ok } from '@fwa/core';
import type { Option } from '@fwa/core';
import { selfBundle } from '@fwa/host-browser/messages';
import { readSelfSources, repoRoot } from '@fwa/host-node';
import { PYODIDE_PINS, extractZipEntry, parsePyodideLock, readZipDirectory, resolveWheels } from '@fwa/python/install';
import type { BundledWheel } from '@fwa/runtime';
import { isCompiledWheel } from '@fwa/runtime';
import { quickJsWasmSha256 } from '@fwa/wasm-tools';
import { amaroForWorkers } from './amaro.ts';
import { bundleWorker } from './bundle.ts';
import { buildWebClient } from './web-client.ts';
import { readLinkage } from './wasm-sections.ts';
import { compatibilityDate } from './workerd.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** The compiled Python packages the shipped host is built with (owner's decision of 2026-12-01: numpy must work). */
export const SHIPPED_PYTHON_PACKAGES: readonly string[] = ['numpy'];

/** The workspace Worker runs without Node's interfaces (owner's decision of 2026-12-01; V10). */
export const WORKSPACE_FLAGS: readonly string[] = ['no_nodejs_compat'];

/** The agent's Worker, vendor SDKs included, also runs without them (7.3). */
export const AGENT_FLAGS: readonly string[] = ['no_nodejs_compat'];

/** And so does the egress Worker. */
export const EGRESS_FLAGS: readonly string[] = ['no_nodejs_compat'];

/** The directory in `out` that holds the static assets. */
const ASSETS = 'assets';

export interface BuildOptions {
  /** Where the built Workers are written. */
  readonly out: string;
  /** The agent's Worker's entry module: the shipped one, or a test's with a scripted model. */
  readonly agentEntry: string;
  /** The compatibility flags of the agent's Worker. */
  readonly agentFlags: readonly string[];
  /** The compiled Python packages built in, by name. Their wheels are read from `wheels`. */
  readonly pythonPackages: readonly string[];
  /** A directory holding the lock file's wheels, by their file names. */
  readonly wheels: string;
  /** How many frames may wait for one follower before it is ended (A4). */
  readonly followQueue: number;
  readonly commit: Option<string>;
  readonly minify: boolean;
}

/** One module of a Worker, as its configuration names it. */
export interface WorkerModule {
  readonly name: string;
  readonly kind: 'esModule' | 'text' | 'data' | 'wasm';
  /** The file in `out` that holds it. */
  readonly file: string;
  readonly bytes: number;
  readonly gzipped: number;
}

export interface BuiltHost {
  readonly agent: readonly WorkerModule[];
  /**
   * The directory in `out` that holds the static assets: the web client's
   * code and stylesheets, and their `_headers`. A deployment uploads it as
   * the agent's Worker's assets (Workers Static Assets, binding `ASSETS`).
   */
  readonly assets: string;
  /** The stand-in for the platform's static assets in local workerd (`assets/local-assets-worker.ts`). */
  readonly localAssets: readonly WorkerModule[];
  readonly egress: readonly WorkerModule[];
  /** The modules of the workspace Worker, which the agent's Worker carries. */
  readonly workspace: readonly WorkerModule[];
  readonly pythonPackages: readonly BundledWheel[];
}

function pinned(name: string, bytes: Uint8Array, expected: string): Uint8Array {
  const found = hashBytes(bytes);
  if (found !== expected) throw new Error(`${name} is not the pinned file: expected sha256 ${expected}, found ${found}`);
  return bytes;
}

interface Library {
  readonly wheel: string;
  readonly path: string;
  readonly module: string;
  readonly bytes: Uint8Array;
}

/**
 * The compiled libraries of the packages to build in, each checked to link
 * against the interpreter alone: a library whose function-address imports
 * (`GOT.func`) name a function the interpreter does not export as WebAssembly
 * would need a wrapper compiled at run time, and is refused here.
 */
async function packageLibraries(names: readonly string[], wheels: string, lockText: string, interpreter: Uint8Array): Promise<{ readonly libraries: readonly Library[]; readonly bundled: readonly BundledWheel[] }> {
  const lock = parsePyodideLock(lockText);
  if (!lock.ok) throw new Error(`the lock file does not parse at ${lock.error.path}`);
  const pins = resolveWheels(lock.value, names);
  if (!pins.ok) throw new Error(`${pins.error.name} is not a package of this interpreter`);
  const exported = new Set(
    readLinkage(interpreter)
      .exports.filter((entry) => entry.kind === 0)
      .map((entry) => entry.name),
  );
  const libraries: Library[] = [];
  const bundled: BundledWheel[] = [];
  for (const pin of pins.value) {
    if (!isCompiledWheel(pin.fileName)) continue;
    if (pin.target !== 'SitePackages') throw new Error(`${pin.name} is a shared library for other packages, which this build does not load`);
    const wheel = pinned(pin.fileName, new Uint8Array(readFileSync(join(wheels, pin.fileName))), pin.sha256);
    const entries = readZipDirectory(wheel);
    if (!entries.ok) throw new Error(`${pin.fileName} is not a readable archive`);
    for (const entry of entries.value) {
      if (entry.kind !== 'File' || !entry.name.endsWith('.so')) continue;
      const pieces: Uint8Array[] = [];
      const extracted = await extractZipEntry(wheel, entry, (piece) => {
        pieces.push(piece.slice());
        return ok(true);
      });
      if (!extracted.ok) throw new Error(`${entry.name} of ${pin.fileName} could not be extracted`);
      const bytes = new Uint8Array(Buffer.concat(pieces));
      const linkage = readLinkage(bytes);
      const own = new Set(linkage.exports.filter((item) => item.kind === 0).map((item) => item.name));
      const foreign = linkage.imports.filter((item) => item.module === 'GOT.func' && !own.has(item.name) && !exported.has(item.name));
      if (foreign.length > 0) throw new Error(`${entry.name} of ${pin.name} takes the address of functions the interpreter does not have as WebAssembly (${foreign.map((item) => item.name).join(', ')}): it cannot be built in`);
      libraries.push({ wheel: pin.fileName, path: entry.name, module: `lib-${libraries.length}.wasm`, bytes });
    }
    bundled.push({ name: pin.name, version: pin.version, fileName: pin.fileName });
  }
  for (const name of names) if (!bundled.some((wheel) => wheel.name === name)) throw new Error(`${name} is not a compiled package: only compiled packages are built in`);
  return { libraries, bundled };
}

export async function buildHost(options: BuildOptions): Promise<BuiltHost> {
  mkdirSync(options.out, { recursive: true });
  const write = (name: string, kind: WorkerModule['kind'], bytes: Uint8Array | string): WorkerModule => {
    const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
    const file = name.replace(/[^A-Za-z0-9._-]/g, '_');
    writeFileSync(join(options.out, file), data);
    return { name, kind, file, bytes: data.length, gzipped: gzipSync(data, { level: 9 }).length };
  };

  // The binaries, each checked against its pin.
  const pyodide = dirname(createRequire(join(repoRoot, 'packages/sandbox/python/package.json')).resolve('pyodide/package.json'));
  const interpreter = pinned('pyodide.asm.wasm', new Uint8Array(readFileSync(join(pyodide, 'pyodide.asm.wasm'))), PYODIDE_PINS.wasm);
  const stdlib = pinned('python_stdlib.zip', new Uint8Array(readFileSync(join(pyodide, 'python_stdlib.zip'))), PYODIDE_PINS.stdlib);
  const lock = pinned('pyodide-lock.json', new Uint8Array(readFileSync(join(pyodide, 'pyodide-lock.json'))), PYODIDE_PINS.lock);
  const quickjs = pinned('quickjs.wasm', new Uint8Array(readFileSync(join(repoRoot, 'packages/sandbox/wasm-tools/dist/quickjs.wasm'))), quickJsWasmSha256);
  const amaro = amaroForWorkers();
  const { libraries, bundled } = await packageLibraries(options.pythonPackages, options.wheels, new TextDecoder().decode(lock), interpreter);

  // The workspace Worker.
  const binaries: WorkerModule[] = [
    write('quickjs.wasm', 'wasm', quickjs),
    write('pyodide.asm.wasm', 'wasm', interpreter),
    write('python_stdlib.zip', 'data', stdlib),
    write('pyodide-lock.json', 'data', lock),
    write('amaro.wasm', 'wasm', amaro.wasm),
    ...libraries.map((library) => write(library.module, 'wasm', library.bytes)),
  ];
  const workspaceModules = `import quickjs from './quickjs.wasm';
import interpreter from './pyodide.asm.wasm';
import stdlib from './python_stdlib.zip';
import lock from './pyodide-lock.json';
import amaro from './amaro.wasm';
${libraries.map((library, index) => `import l${index} from './${library.module}';`).join('\n')}
export const modules = { quickjs, interpreter, interpreterSha256: ${JSON.stringify(PYODIDE_PINS.wasm)}, stdlib, lock, amaro, libraries: [${libraries
    .map((library, index) => `{ wheel: ${JSON.stringify(library.wheel)}, path: ${JSON.stringify(library.path)}, module: l${index} }`)
    .join(', ')}] };
`;
  const workspaceCode = await bundleWorker({ entry: join(here, '../workspace/workspace-worker.ts'), external: ['./fwa-workspace-modules.js'], plugins: [amaro.plugin], minify: options.minify });
  const workspaceMain = write('workspace.js', 'text', workspaceCode);
  const workspaceGlue = write('fwa-workspace-modules.js', 'text', workspaceModules);

  // What the agent's Worker was deployed with.
  const self = write('self.json', 'text', selfBundle.encode(readSelfSources('cloudflare', () => options.commit)));
  const page = await buildWebClient(join(options.out, ASSETS), options.minify);
  const id = hashBytes(new Uint8Array([...workspaceCode, ...new TextEncoder().encode(workspaceModules)])).slice(0, 16);
  const deployment = `import workspaceCode from './workspace.js';
import workspaceModules from './fwa-workspace-modules.js';
import quickjs from './quickjs.wasm';
import interpreter from './pyodide.asm.wasm';
import stdlib from './python_stdlib.zip';
import lock from './pyodide-lock.json';
import amaro from './amaro.wasm';
import self from './self.json';
${libraries.map((library, index) => `import l${index} from './${library.module}';`).join('\n')}
export const deployment = {
  workspace: {
    id: ${JSON.stringify(`workspace-${id}`)},
    compatibilityDate: ${JSON.stringify(compatibilityDate())},
    compatibilityFlags: ${JSON.stringify(WORKSPACE_FLAGS)},
    mainModule: 'workspace.js',
    modules: {
      'workspace.js': workspaceCode,
      'fwa-workspace-modules.js': workspaceModules,
      'quickjs.wasm': quickjs,
      'pyodide.asm.wasm': interpreter,
      'python_stdlib.zip': { data: stdlib },
      'pyodide-lock.json': { data: lock },
      'amaro.wasm': amaro,
${libraries.map((library, index) => `      ${JSON.stringify(library.module)}: l${index},`).join('\n')}
    },
  },
  quickjs,
  pyodideLock: lock,
  self,
  pythonPackages: ${JSON.stringify(bundled)},
  followQueue: ${JSON.stringify(options.followQueue)},
  page: ${JSON.stringify(page)},
};
`;
  const deploymentModule = write('fwa-deployment.js', 'esModule', deployment);
  const agentMain = write('agent.js', 'esModule', await bundleWorker({ entry: options.agentEntry, external: ['./fwa-deployment.js'], plugins: [], minify: options.minify }));
  const egressMain = write('egress.js', 'esModule', await bundleWorker({ entry: join(here, '../egress/egress-worker.ts'), external: [], plugins: [], minify: options.minify }));
  const assetsMain = write('local-assets.js', 'esModule', await bundleWorker({ entry: join(here, '../assets/local-assets-worker.ts'), external: [], plugins: [], minify: options.minify }));

  return {
    agent: [agentMain, deploymentModule, workspaceMain, workspaceGlue, self, ...binaries],
    egress: [egressMain],
    assets: ASSETS,
    localAssets: [assetsMain],
    workspace: [workspaceMain, workspaceGlue, ...binaries],
    pythonPackages: bundled,
  };
}
