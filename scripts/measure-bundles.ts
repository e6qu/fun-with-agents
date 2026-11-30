// Measures bundle sizes against the budgets of design 3.8 (and assumption V6).
// Run with: node scripts/measure-bundles.ts
// It reports; it does not yet fail the build, because the hosts whose bundles
// these budgets describe (browser, Cloudflare) do not exist yet.

import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

interface Target {
  readonly name: string;
  readonly entry: string;
  readonly platform: 'browser' | 'neutral';
  readonly budgetBytes: number;
}

const targets: readonly Target[] = [
  { name: 'core (pure agent core)', entry: 'packages/core/src/index.ts', platform: 'browser', budgetBytes: 150_000 },
  { name: 'core + codec', entry: 'packages/codec/src/index.ts', platform: 'browser', budgetBytes: 150_000 },
  { name: 'Claude adapter with its SDK', entry: 'packages/provider-anthropic/src/index.ts', platform: 'browser', budgetBytes: 1_000_000 },
  { name: 'OpenAI adapter with its SDK', entry: 'packages/provider-openai/src/index.ts', platform: 'browser', budgetBytes: 1_000_000 },
  { name: 'agent side: runtime, tools, egress, both adapters', entry: 'scripts/bundle-entry-agent.ts', platform: 'browser', budgetBytes: 1_000_000 },
];

for (const target of targets) {
  const result = await build({
    entryPoints: [target.entry],
    bundle: true,
    write: false,
    minify: true,
    format: 'esm',
    platform: target.platform,
    target: 'es2023',
    logLevel: 'silent',
    conditions: ['workerd', 'browser'],
  });
  const output = result.outputFiles[0];
  if (output === undefined) throw new Error(`no output for ${target.name}`);
  const gzipped = gzipSync(output.contents, { level: 9 }).length;
  const share = Math.round((gzipped / target.budgetBytes) * 100);
  console.log(`${target.name}: ${(output.contents.length / 1024).toFixed(0)} KiB minified, ${(gzipped / 1024).toFixed(0)} KiB gzipped (${share}% of the ${(target.budgetBytes / 1000).toFixed(0)} KB budget)`);
}
