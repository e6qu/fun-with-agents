// Bundling a Worker's entry module into one ES module (Node-side, at build
// time). Imports named in `external` stay imports of other modules of the
// Worker: compiled WebAssembly, bytes, or modules the build writes.

import * as esbuild from 'esbuild';
import type { Plugin } from 'esbuild';

export interface BundleOptions {
  readonly entry: string;
  readonly external: readonly string[];
  readonly plugins: readonly Plugin[];
  /** Whether to minify: the shipped Workers are, a test's may not be. */
  readonly minify: boolean;
}

export async function bundleWorker(options: BundleOptions): Promise<Uint8Array> {
  const result = await esbuild.build({
    entryPoints: [options.entry],
    bundle: true,
    write: false,
    minify: options.minify,
    format: 'esm',
    // As a browser has it: packages name in their `browser` field the parts that stand in for Node's (the Claude SDK does).
    platform: 'browser',
    target: 'es2023',
    logLevel: 'silent',
    legalComments: 'none',
    conditions: ['workerd', 'worker', 'browser'],
    plugins: [...options.plugins],
    // `node:*` stays as written: the interpreter's loader names Node's modules in branches it takes only on Node.
    external: [...options.external, 'cloudflare:*', 'node:*'],
  });
  const output = result.outputFiles[0];
  if (output === undefined || result.outputFiles.length !== 1) throw new Error(`bundling ${options.entry} did not give one file`);
  return output.contents;
}
