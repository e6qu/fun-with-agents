// What a realm on Node and Deno is started with: its database, the settings of
// its filesystem, and where the executors' binaries are in this checkout. A
// session's own realm and a named sandbox's (section 28) are started alike.

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { wasiToolPins } from '@fwa/wasm-tools';
import type { Chunking } from '@fwa/workspace-core';
import type { RealmOptions } from './realm-options.ts';
import { QUICKJS_STACK_BYTES, SITE_PACKAGES } from '../session/assemble-session.ts';
import { repoRoot } from '../session/self-sources.ts';

/** The settings of a realm that come from the configuration (12: sandbox parameters). */
export interface RealmSettings {
  readonly pageCacheBytes: number;
  readonly maxFileBytes: number;
  readonly maxLayerDepth: number;
  readonly chunking: Chunking;
  /** Where the agent works; Python sees it as its working directory. */
  readonly workingDirectory: string;
}

/** Where the realm's binaries are: QuickJS, the interpreter and its files, the TypeScript compiler, the WASI tools. */
export function realmBinaries(): Pick<RealmOptions, 'quickjsWasm' | 'python' | 'typescript' | 'wasiTools'> {
  const pyodide = dirname(createRequire(join(repoRoot, 'packages/sandbox/python/package.json')).resolve('pyodide/package.json'));
  return {
    quickjsWasm: join(repoRoot, 'packages/sandbox/wasm-tools/dist/quickjs.wasm'),
    python: { kind: 'Pyodide', wasm: join(pyodide, 'pyodide.asm.wasm'), stdlib: join(pyodide, 'python_stdlib.zip'), lock: join(pyodide, 'pyodide-lock.json') },
    // The TypeScript indexer parses with the compiler this repository is itself checked with (22.7).
    typescript: { kind: 'Compiler', source: createRequire(join(repoRoot, 'package.json')).resolve('typescript/lib/typescript.js') },
    wasiTools: wasiToolPins.map((tool) => ({ name: tool.name, wasm: join(repoRoot, `packages/sandbox/wasm-tools/dist/${tool.name}.wasm`), sha256: tool.sha256 })),
  };
}

export function realmOptionsFor(database: string, settings: RealmSettings): RealmOptions {
  return {
    database,
    pageCacheBytes: settings.pageCacheBytes,
    maxFileBytes: settings.maxFileBytes,
    maxLayerDepth: settings.maxLayerDepth,
    chunking: settings.chunking,
    stackBytes: QUICKJS_STACK_BYTES,
    ...realmBinaries(),
    sitePackages: SITE_PACKAGES,
    workspaceMount: settings.workingDirectory,
  };
}
