// Measures bundle sizes against the budgets of design 3.8 (and assumption V6).
// Run with: node scripts/measure-bundles.ts
// Run alone it reports every bundle below. `scripts/budgets.ts` uses the same
// measurement to enforce the two that are budgets.
//
// Each bundle here is a part of the code bundled alone, not a host's real
// artefact: no Cloudflare host exists yet, and the browser host's own scripts
// are built by `packages/host-browser/src/node/build.ts` and measured by
// `scripts/budgets.ts`.

import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

export interface BundleTarget {
  readonly name: string;
  /** The entry points, relative to the repository. More than one is bundled as one module that exports them all. */
  readonly entries: readonly string[];
  readonly budgetBytes: number;
}

export interface BundleSize {
  readonly minifiedBytes: number;
  readonly gzippedBytes: number;
}

/** The pure core with the codecs its messages and events are read and written with: what a browser loads to be an agent core. */
export const CORE_BUNDLE: BundleTarget = { name: 'core with its codecs', entries: ['packages/core/src/index.ts', 'packages/codec/src/index.ts'], budgetBytes: 150_000 };
/** Everything on the agent side except a host package: what an agent Worker would carry. */
export const AGENT_BUNDLE: BundleTarget = { name: 'agent side: runtime, tools, egress, both adapters', entries: ['scripts/bundle-entry-agent.ts'], budgetBytes: 1_000_000 };

const targets: readonly BundleTarget[] = [
  { name: 'core (pure agent core)', entries: ['packages/core/src/index.ts'], budgetBytes: 150_000 },
  CORE_BUNDLE,
  { name: 'Claude adapter with its SDK', entries: ['packages/provider-anthropic/src/index.ts'], budgetBytes: 1_000_000 },
  { name: 'OpenAI adapter with its SDK', entries: ['packages/provider-openai/src/index.ts'], budgetBytes: 1_000_000 },
  AGENT_BUNDLE,
];

/**
 * Modules of the runtime the bundle names but does not hold. The fact store's
 * SQLite wrapper (`packages/facts/src/sql.ts`) is exported beside the pure
 * fact code and imports Node's SQLite; a browser or Worker host would bring
 * its own store in its place. The wrapper's own code is counted.
 */
const PLATFORM_MODULES: readonly string[] = ['node:sqlite'];

const repository = fileURLToPath(new URL('..', import.meta.url));

/** Bundles an entry point as a browser or a Worker would load it, and measures it minified and gzipped at the highest level. */
export async function measureBundle(target: BundleTarget): Promise<BundleSize> {
  const result = await build({
    absWorkingDir: repository,
    stdin: { contents: target.entries.map((entry, index) => `export * as entry${index} from './${entry}';`).join('\n'), resolveDir: repository, loader: 'ts' },
    external: [...PLATFORM_MODULES],
    bundle: true,
    write: false,
    minify: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2023',
    logLevel: 'silent',
    conditions: ['workerd', 'browser'],
  });
  const output = result.outputFiles[0];
  if (output === undefined) throw new Error(`no output for ${target.name}`);
  return { minifiedBytes: output.contents.length, gzippedBytes: gzipSync(output.contents, { level: 9 }).length };
}

if (import.meta.main) {
  for (const target of targets) {
    const size = await measureBundle(target);
    const share = Math.round((size.gzippedBytes / target.budgetBytes) * 100);
    console.log(`${target.name}: ${(size.minifiedBytes / 1024).toFixed(0)} KiB minified, ${(size.gzippedBytes / 1024).toFixed(0)} KiB gzipped (${share}% of the ${(target.budgetBytes / 1000).toFixed(0)} KB budget)`);
  }
}
