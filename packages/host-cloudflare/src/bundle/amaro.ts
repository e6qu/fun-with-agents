// The type remover for the workspace Worker (Node-side, at build time). See
// `workspace/type-remover.ts` for why: amaro compiles the WebAssembly it
// carries as base64 when it is loaded, which the platform refuses. The build
// takes the bytes out, so that they become a module the platform compiles at
// load, and changes amaro's source in exactly two places: the line that
// compiled the bytes reads the compiled module instead, and the text codecs
// it asks Node's `util` for are taken from the global scope, which has them.
// Anything else in its source that differs from what is expected stops the
// build.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Plugin } from 'esbuild';

const require = createRequire(import.meta.url);

/** Kept in step with `workspace/type-remover.ts`. */
const MODULE_GLOBAL = '__fwaAmaroModule';

const COMPILE = /var \{ Buffer: Buffer2 \} = require\("node:buffer"\);\s*var bytes = Buffer2\.from\("([A-Za-z0-9+/=]+)", "base64"\);\s*var wasmModule = new WebAssembly\.Module\(bytes\);/;
const CODECS = 'var { TextDecoder, TextEncoder } = require("util");';

export interface Amaro {
  /** amaro's WebAssembly, as the pinned package carries it. */
  readonly wasm: Uint8Array;
  readonly plugin: Plugin;
}

function only(text: string, pattern: RegExp | string): void {
  const count = typeof pattern === 'string' ? text.split(pattern).length - 1 : (text.match(new RegExp(pattern.source, 'g')) ?? []).length;
  if (count !== 1) throw new Error(`amaro's source is not the one this build knows: ${String(pattern).slice(0, 60)} occurs ${count} times`);
}

export function amaroForWorkers(): Amaro {
  const file = require.resolve('amaro');
  const source = readFileSync(file, 'utf8');
  only(source, COMPILE);
  only(source, CODECS);
  const base64 = COMPILE.exec(source)?.[1];
  if (base64 === undefined) throw new Error('amaro carries no WebAssembly');
  const wasm = new Uint8Array(Buffer.from(base64, 'base64'));
  const changed = source.replace(COMPILE, `var wasmModule = globalThis.${MODULE_GLOBAL};`).replace(CODECS, 'var { TextDecoder, TextEncoder } = globalThis;');
  if (/require\("(node:)?[a-z]+"\)/.test(changed)) throw new Error('amaro still asks for a module of Node after the change');
  const plugin: Plugin = {
    name: 'fwa-amaro-for-workers',
    setup(build) {
      build.onLoad({ filter: /[\\/]amaro[\\/]dist[\\/]index\.js$/ }, (args) => {
        if (args.path !== file) throw new Error(`a second copy of amaro at ${args.path}`);
        return { contents: changed, loader: 'js' };
      });
    },
  };
  return { wasm, plugin };
}
