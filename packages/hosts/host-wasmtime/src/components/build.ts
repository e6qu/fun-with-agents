// Builds the two components of the wasmtime host (P5, 7.3) from the
// repository's own TypeScript: each entry is bundled into one module with the
// repository's esbuild, then made a component for its world in
// `wit/world.wit` by ComponentizeJS (SpiderMonkey compiled to WebAssembly,
// with the module evaluated and snapshotted at build time). Beside them the
// build writes what the host hands the agent when it opens a session: what the
// build is made of (section 16) and the Python interpreter's lock file.
//
// ComponentizeJS is not a dependency of the workspace: it is some hundreds of
// megabytes, and only this build uses it. It is installed in `toolchain/`
// with npm and the lock file there (`npm ci --ignore-scripts`).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readSelfSources, repoRoot } from '@fwa/host-node';
import type { Option } from '@fwa/core';
import { selfBundle } from '@fwa/host-browser/messages';
import type { Plugin } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '../..');
const require = createRequire(join(repoRoot, 'package.json'));
// esbuild is the repository's own build tool, pinned at its root.
const esbuild = require('esbuild') as typeof import('esbuild');

export const WIT = join(packageRoot, 'wit');
export const TOOLCHAIN = join(packageRoot, 'toolchain');

/** The entry modules as shipped. A test builds the agent with an entry of its own, which runs a scripted model. */
export const ENTRIES = {
  agent: join(packageRoot, 'src/guest/agent-main.ts'),
  realm: join(packageRoot, 'src/guest/realm.ts'),
} as const;

/** What a build wrote, and what it measured. */
export interface Built {
  readonly agent: BuiltComponent;
  readonly realm: BuiltComponent;
  readonly selfBundle: string;
  readonly pyodideLock: string;
}

interface ComponentizeOptions {
  readonly sourcePath: string;
  readonly witPath: string;
  readonly worldName: string;
  readonly disableFeatures: readonly string[];
}

type Componentize = (options: ComponentizeOptions) => Promise<{ readonly component: Uint8Array }>;

async function componentizer(): Promise<Componentize> {
  const entry = join(TOOLCHAIN, 'node_modules/@bytecodealliance/componentize-js/src/componentize.js');
  if (!existsSync(entry)) throw new Error(`ComponentizeJS is not installed: run \`npm ci --ignore-scripts\` in ${TOOLCHAIN}`);
  const loaded: unknown = await import(pathToFileURL(entry).href);
  const found: unknown = typeof loaded === 'object' && loaded !== null ? Reflect.get(loaded, 'componentize') : undefined;
  if (typeof found !== 'function') throw new Error('ComponentizeJS does not export `componentize`');
  return (options) => Reflect.apply(found, undefined, [options]);
}

/**
 * Pyodide's loader works out at load time which environment it is in, and an
 * engine that is none of those it knows makes it throw before anything else
 * runs. A component has no WebAssembly to run Pyodide on (its realm is opened
 * with no Python executor), so the loader is replaced by a module that says
 * so if it is ever called.
 */
const NO_PYODIDE = `const absent = () => { throw new Error('this host has no Python interpreter'); };
export const loadPyodide = absent;
export const version = 'none';
export default absent;`;

const withoutPyodide: Plugin = {
  name: 'fwa-without-pyodide',
  setup(build) {
    build.onResolve({ filter: /^pyodide(\/pyodide\.asm\.mjs)?$/ }, (args) => ({ path: args.path, namespace: 'fwa-no-pyodide' }));
    build.onLoad({ filter: /.*/, namespace: 'fwa-no-pyodide' }, () => ({ contents: NO_PYODIDE, loader: 'js' }));
  },
};

/**
 * A component has none of Node's modules, and with Pyodide's loader replaced
 * nothing it bundles has a reason to name one: a module that does is an error
 * of the build, not an import left for the engine to fail on.
 */
const noNode: Plugin = {
  name: 'fwa-no-node',
  setup(build) {
    build.onResolve({ filter: /^node:/ }, (args) => ({ errors: [{ text: `${args.importer} imports ${args.path}, which a component does not have` }] }));
  },
};

async function bundle(entry: string): Promise<Uint8Array> {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'esm',
    // The engine offers what a browser's Worker does (fetch, streams, text codecs, crypto, timers), so packages are taken as built for one.
    platform: 'browser',
    target: 'es2023',
    logLevel: 'silent',
    legalComments: 'none',
    plugins: [withoutPyodide, noNode],
    // The world's imports are resolved by ComponentizeJS, to the component's imports.
    external: ['fwa:host/*'],
  });
  const file = result.outputFiles[0];
  if (file === undefined || result.outputFiles.length !== 1) throw new Error(`building ${entry} did not give one file`);
  if (result.warnings.length > 0) throw new Error(`building ${entry}: ${result.warnings.map((warning) => warning.text).join('; ')}`);
  return file.contents;
}

/** One component as built: where it is, and the sizes of the bundled module and of the component. */
export interface BuiltComponent {
  readonly path: string;
  readonly moduleBytes: number;
  readonly componentBytes: number;
  readonly seconds: number;
}

/**
 * Bundles `entry` and makes it a component of `world` at `<out>/<name>.wasm`.
 * `disable` names engine features the component is built without; a feature
 * left out imports nothing.
 */
export async function buildComponent(out: string, name: string, entry: string, world: string, disable: readonly string[]): Promise<BuiltComponent> {
  mkdirSync(out, { recursive: true });
  const componentize = await componentizer();
  const module = await bundle(entry);
  const source = join(out, `${name}.js`);
  writeFileSync(source, module);
  const started = performance.now();
  const { component } = await componentize({ sourcePath: source, witPath: WIT, worldName: world, disableFeatures: disable });
  const seconds = (performance.now() - started) / 1000;
  const path = join(out, `${name}.wasm`);
  writeFileSync(path, component);
  return { path, moduleBytes: module.length, componentBytes: component.length, seconds };
}

/**
 * Bundles and componentizes the agent and the realm into `out`. The realm is
 * built without the engine's HTTP support, so its component imports no
 * wasi:http at all and could not be given a network by any host.
 */
export async function buildComponents(out: string, entries: { readonly agent: string; readonly realm: string }, commit: (repository: string) => Option<string>): Promise<Built> {
  const agent = await buildComponent(out, 'agent', entries.agent, 'agent', ['fetch-event']);
  const realm = await buildComponent(out, 'realm', entries.realm, 'workspace-realm', ['http', 'fetch-event']);

  const self = join(out, 'self.json');
  writeFileSync(self, selfBundle.encode(readSelfSources('wasmtime', commit)));
  const pyodide = dirname(createRequire(join(repoRoot, 'packages/sandbox/python/package.json')).resolve('pyodide/package.json'));
  const lock = join(out, 'pyodide-lock.json');
  writeFileSync(lock, readFileSync(join(pyodide, 'pyodide-lock.json')));
  return {
    agent,
    realm,
    selfBundle: self,
    pyodideLock: lock,
  };
}
