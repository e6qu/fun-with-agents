// Builds the scripts of the browser host from the repository's own TypeScript
// (7.3): the page, the agent's Worker, the installers it loads on first use
// (`installers.ts`) and the hook Worker for the app origin; the frame and the
// realm's Worker for the sandbox origin. Each is one file, so that a Worker's
// script imports nothing and the sandbox origin's policy can forbid every
// request. The agent's Worker and the hook Worker are classic scripts (see
// `ScriptKind`).
//
// Nothing is written to disk here: the server holds what is built, and the
// static build (`static-build.ts`) writes it out.

import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildOptions, Plugin } from 'esbuild';
import { INSTALLERS_SCRIPT, installersOnDemand } from './installers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '../../../../../package.json'));
// esbuild is the repository's own build tool, pinned at its root.
const esbuild = require('esbuild') as typeof import('esbuild');

/** The entry modules of the host as shipped. A test builds with an agent of its own, which runs a scripted model. */
export const ENTRIES = {
  page: resolve(here, '../web/page/main.ts'),
  agent: resolve(here, '../web/agent-main.ts'),
  hooks: resolve(here, '../web/hook-worker-main.ts'),
  frame: resolve(here, '../web/page/frame.ts'),
  realm: resolve(here, '../web/realm-worker.ts'),
} as const;

export interface BuildEntries {
  readonly page: string;
  readonly agent: string;
  /** The hook Worker, which the agent's Worker starts (H3). */
  readonly hooks: string;
  readonly frame: string;
  readonly realm: string;
}

export interface Built {
  readonly page: Uint8Array;
  readonly agent: Uint8Array;
  readonly installers: Uint8Array;
  readonly hooks: Uint8Array;
  readonly frame: Uint8Array;
  readonly realm: Uint8Array;
}

/**
 * The type remover (`amaro`, the one Node has built in) is written for Node
 * and asks for two of its modules by name. All it takes from them exists in a
 * browser: the text codecs, and reading base64, which is how it carries its
 * own WebAssembly.
 */
const NODE_PARTS: { readonly [name: string]: string } = {
  util: 'export const TextDecoder = globalThis.TextDecoder; export const TextEncoder = globalThis.TextEncoder;',
  'node:util': 'export const TextDecoder = globalThis.TextDecoder; export const TextEncoder = globalThis.TextEncoder;',
  'node:buffer': `export const Buffer = { from(text, encoding) {
  if (encoding !== 'base64') throw new Error('only base64 is read here');
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
} };`,
};

const browserParts: Plugin = {
  name: 'fwa-browser-parts',
  setup(build) {
    build.onResolve({ filter: /^(util|node:util|node:buffer)$/ }, (args) => (/[\\/]node_modules[\\/](\.pnpm[\\/])?amaro/.test(args.importer) ? { path: args.path, namespace: 'fwa-node-part' } : undefined));
    build.onLoad({ filter: /.*/, namespace: 'fwa-node-part' }, (args) => ({ contents: NODE_PARTS[args.path] ?? '', loader: 'js' }));
  },
};

/**
 * Pyodide's loader names Node's modules in branches it takes only on Node:
 * those imports stay as written, and are never reached here. Any other
 * module that imports one is an error of the build, not an import left for
 * the platform to fail on: the browser bundles must not reach `node:`
 * anything.
 */
const nodeOnlyInPyodide: Plugin = {
  name: 'fwa-node-only-in-pyodide',
  setup(build) {
    build.onResolve({ filter: /^node:/ }, (args) =>
      /[\\/]node_modules[\\/]\.pnpm[\\/]pyodide@[^\\/]+[\\/]node_modules[\\/]pyodide[\\/]/.test(args.importer)
        ? { path: args.path, external: true }
        : { errors: [{ text: `${args.importer} imports ${args.path}, which the browser does not have` }] },
    );
  },
};

/**
 * How a script is loaded: as a module, or as a classic script. A Worker
 * started from a blob in an opaque origin, the realm on a static host, can
 * only be a classic one; there `import.meta.url`, which the WebAssembly
 * loaders read to find their files, is the script's own address.
 *
 * The agent's Worker is a classic script too, for its heap. A module keeps
 * the code of its top level alive after it has run (V8 holds it to resume
 * the module), which for the agent is about 290 KB of bytecode; a classic
 * script's top level is freed once it has run. esbuild marks a classic
 * script strict, as the modules it is built from were.
 */
export type ScriptKind = 'Module' | 'Classic';

/** Builds one entry into one script. A warning fails the build. */
export async function bundle(entry: string, kind: ScriptKind): Promise<Uint8Array> {
  return build(entry, { entryPoints: [entry], ...scriptOptions(kind) });
}

/** Builds the installers' script, which the agent's Worker loads on a session's first install. */
export async function bundleInstallers(): Promise<Uint8Array> {
  const options = scriptOptions('Classic');
  return build('the installers', {
    ...options,
    stdin: { contents: INSTALLERS_SCRIPT.contents, resolveDir: here, loader: 'js' },
    globalName: INSTALLERS_SCRIPT.globalName,
    plugins: [INSTALLERS_SCRIPT.plugin, ...(options.plugins ?? [])],
  });
}

function scriptOptions(kind: ScriptKind): BuildOptions {
  return {
    bundle: true,
    write: false,
    format: kind === 'Module' ? 'esm' : 'iife',
    ...(kind === 'Classic' ? { define: { 'import.meta.url': 'self.location.href' } } : {}),
    platform: 'browser',
    target: 'es2023',
    logLevel: 'silent',
    legalComments: 'none',
    // In this order: amaro's two imports of Node are given their browser parts first.
    plugins: [...(kind === 'Classic' ? [installersOnDemand] : []), browserParts, nodeOnlyInPyodide],
  };
}

async function build(name: string, options: BuildOptions): Promise<Uint8Array> {
  const result = await esbuild.build(options);
  const file = result.outputFiles[0];
  if (file === undefined || result.outputFiles.length !== 1) throw new Error(`building ${name} did not give one file`);
  if (result.warnings.length > 0) throw new Error(`building ${name}: ${result.warnings.map((warning) => warning.text).join('; ')}`);
  return file.contents;
}

/** Builds the host's scripts. A failure to build is an error: nothing half-built is served. */
export async function buildBrowserHost(entries: BuildEntries): Promise<Built> {
  const [page, agent, installers, hooks, frame, realm] = await Promise.all([
    bundle(entries.page, 'Module'),
    bundle(entries.agent, 'Classic'),
    bundleInstallers(),
    bundle(entries.hooks, 'Classic'),
    bundle(entries.frame, 'Module'),
    bundle(entries.realm, 'Module'),
  ]);
  return { page, agent, installers, hooks, frame, realm };
}
