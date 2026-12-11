// The sandbox's test runner in QuickJS with the TypeScript compiler, over a
// workspace view, driven as the realm drives it: for tests of the runner.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import type { SyncFs } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { QuickJs, compileQuickJs } from '@fwa/wasm-tools';
import type { WasmModule } from '@fwa/wasm-tools';
import { TEST_HOST_CALLS, testHostCall } from '../../src/realm/test-files.ts';
import { testReportCodec } from '../../src/realm/test-report.ts';
import type { TestReport } from '../../src/realm/test-report.ts';
import { TEST_RUNNER_PROGRAM, driveTests } from '../../src/realm/test-runner.ts';

let wasm: Promise<WasmModule> | undefined;
let compiler: string | undefined;

export interface EngineRun {
  readonly report: TestReport;
  readonly stdout: string;
  readonly stderr: string;
  /** The host calls the run made, by name. */
  readonly calls: readonly string[];
  /** How far the virtual clock moved. */
  readonly clock: number;
}

/** Runs `files` from `root` and answers with the runner's report, or throws with why there is none. */
export async function runTestsInEngine(fs: SyncFs, root: string, files: readonly string[]): Promise<EngineRun> {
  wasm ??= compileQuickJs(readFileSync(new URL('../../../wasm-tools/dist/quickjs.wasm', import.meta.url)));
  compiler ??= readFileSync(createRequire(new URL('../../../../../package.json', import.meta.url)).resolve('typescript/lib/typescript.js'), 'utf8');
  let clock = 0;
  let stdout = '';
  let stderr = '';
  const calls: string[] = [];
  const engine = QuickJs.instantiate(
    await wasm,
    { memoryBytes: 512 * 1024 * 1024, stackBytes: 256 * 1024 },
    {
      shouldInterrupt: () => 'Continue',
      callSync: (name, argsJson) => {
        calls.push(name);
        if (!TEST_HOST_CALLS.includes(name)) return { kind: 'Threw', message: `the test runner has no host call "${name}"` };
        return testHostCall(fs, name, JSON.parse(argsJson) as string[]);
      },
      callAsync: () => undefined,
      log: (level, text) => {
        if (level === 'warn' || level === 'error') stderr += `${text}\n`;
        else stdout += `${text}\n`;
      },
      nowMs: () => 1_700_000_000_000 + clock,
      random: () => 0.5,
    },
  );
  try {
    const loaded = engine.evalScript(`${compiler}\n;void 0;`, 'typescript.js');
    if (loaded.kind !== 'Returned') throw new Error(`the compiler did not load: ${JSON.stringify(loaded)}`);
    const program = engine.evalScript(TEST_RUNNER_PROGRAM, 'test-runner.js');
    if (program.kind !== 'Returned') throw new Error(`the runner did not load: ${JSON.stringify(program)}`);
    const started = engine.startAsyncMain(`return await __fwaRunTests(${JSON.stringify(root)}, ${JSON.stringify(files)});`, 'tests.js');
    if (started.kind !== 'Started') throw new Error(`the run did not start: ${JSON.stringify(started)}`);
    const driven = driveTests(engine, (ms) => {
      clock += ms;
    });
    if (driven.kind !== 'Done') throw new Error(`the run did not end: ${JSON.stringify(driven)}`);
    const state = engine.mainState();
    if (state.kind !== 'Fulfilled' || state.value.kind !== 'Json') throw new Error(`the runner did not answer: ${JSON.stringify(state)}`);
    const report = parseJson(testReportCodec, state.value.json);
    if (!report.ok) throw new Error(`the runner answered something that is not a report: ${state.value.json.slice(0, 500)}`);
    return { report: report.value, stdout, stderr, calls, clock };
  } finally {
    engine.dispose();
  }
}
