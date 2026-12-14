import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { wasiToolPins } from '@fwa/wasm-tools';
import process from 'node:process';
import { observer } from '@fwa/runtime';
import type { NodeWorkspaceOptions } from '../src/index.ts';
import { stderrTelemetry } from '../src/observability/process-signals.ts';
import { hostUnderTest } from '../src/testing/testing.ts';
import { typescriptCompiler } from '../src/realm/typescript-files.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, '../../../..');
const require = createRequire(join(repoRoot, 'packages/sandbox/python/package.json'));
const pyodide = dirname(require.resolve('pyodide/package.json'));

/** The runtime these tests run on, and so the one the realm runs on. */
export const host = hostUnderTest();

export function tempDirectory(name: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `fwa-${name}-`)));
}

export function workspaceOptions(directory: string, prelude: string, overrides: Partial<NodeWorkspaceOptions> = {}): NodeWorkspaceOptions {
  return {
    host,
    realm: {
      database: join(directory, 'workspace.sqlite'),
      pageCacheBytes: 8 * 1024 * 1024,
      maxFileBytes: 64 * 1024 * 1024,
      maxLayerDepth: 16,
      chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
      stackBytes: 256 * 1024,
      quickjsWasm: join(repoRoot, 'packages/sandbox/wasm-tools/dist/quickjs.wasm'),
      python: { kind: 'Pyodide', wasm: join(pyodide, 'pyodide.asm.wasm'), stdlib: join(pyodide, 'python_stdlib.zip'), lock: join(pyodide, 'pyodide-lock.json') },
      typescript: typescriptCompiler(repoRoot),
      wasiTools: wasiToolPins.map((tool) => ({ name: tool.name, wasm: join(repoRoot, `packages/sandbox/wasm-tools/dist/${tool.name}.wasm`), sha256: tool.sha256 })),
      sitePackages: '/.agent/site-packages',
      workspaceMount: '/workspace',
    },
    prelude: () => prelude,
    hardKillGraceMs: 2_000,
    // What the realm writes to standard error is a warning: shown, as a test's diagnostics are.
    log: observer(stderrTelemetry((text) => process.stderr.write(text), false), 'realm', Date.now),
    ...overrides,
  };
}
