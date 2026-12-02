/**
 * Measurement for V11 and 18.3 step 5: the repository's own test suites run
 * by the sandbox's test runner, in QuickJS with the TypeScript compiler, the
 * way `run_tests` runs them, but over the files of this checkout.
 *
 *   node packages/sandbox/wasm-tools/bench/tests-in-quickjs.ts <component>/<package> [<component>/<package> ...]
 *
 * It runs every `test/*.test.ts` of the packages named in one engine and
 * prints, for each file, how many tests passed and every failure with its
 * message. The host here only hands out file text, as the realm does. Every
 * number printed is from this run.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { QuickJs, compileQuickJs } from '../src/index.ts';
import { TEST_RUNNER_PROGRAM } from '../../workspace-host/src/realm/test-runner.ts';

const repo = resolve(import.meta.dirname, '../../../..');
const wasm = await compileQuickJs(readFileSync(join(repo, 'packages/sandbox/wasm-tools/dist/quickjs.wasm')));
const ts = readFileSync(createRequire(join(repo, 'package.json')).resolve('typescript/lib/typescript.js'), 'utf8');
const packages = process.argv.slice(2);
const files = packages.flatMap((pkg) => readdirSync(join(repo, 'packages', pkg, 'test')).filter((name) => name.endsWith('.test.ts')).map((name) => `/repo/packages/${pkg}/test/${name}`));
const started = Date.now();
let reads = 0;
const engine = QuickJs.instantiate(wasm, { memoryBytes: 512 * 1024 * 1024, stackBytes: 256 * 1024 }, {
  shouldInterrupt: () => 'Continue',
  callSync: (name, args) => {
    const [path] = JSON.parse(args) as [string];
    reads++;
    try {
      return { kind: 'Returned', json: JSON.stringify({ kind: 'Text', text: readFileSync(join(repo, path.slice('/repo'.length)), 'utf8') }) };
    } catch {
      return { kind: 'Returned', json: JSON.stringify({ kind: 'Missing', why: 'there is no such file' }) };
    }
  },
  callAsync: () => undefined,
  log: (level, text) => process.stderr.write(`[${level}] ${text}\n`),
  nowMs: () => Date.now(),
  random: () => Math.random(),
});
const c = engine.evalScript(`${ts}\n;void 0;`, 'typescript.js');
console.log('compiler', c.kind, Date.now() - started, 'ms');
const r = engine.evalScript(TEST_RUNNER_PROGRAM, 'runner.js');
console.log('runner', r.kind, r.kind === 'Threw' ? r.error.message : '');
const s = engine.startAsyncMain(`return await __fwaRunTests('/repo', ${JSON.stringify(files)});`, 'main.js');
console.log('start', s.kind, s.kind === 'Threw' ? s.error.message : '');
for (;;) {
  const jobs = engine.runJobs();
  if (jobs.kind !== 'Idle') { console.log('jobs', jobs); break; }
  const state = engine.mainState();
  if (state.kind === 'Pending') { console.log('stuck pending'); break; }
  if (state.kind === 'Fulfilled' && state.value.kind === 'Json') {
    const report = JSON.parse(state.value.json) as { files: { path: string; loaded: boolean; problem: string; tests: { name: string; outcome: string; message: string }[] }[] };
    let pass = 0, fail = 0;
    for (const file of report.files) {
      const p = file.tests.filter((t) => t.outcome === 'Passed').length;
      const f = file.tests.filter((t) => t.outcome === 'Failed');
      pass += p; fail += f.length;
      console.log(`${file.path}: ${file.loaded ? '' : `NOT LOADED ${file.problem} `}${p} passed, ${f.length} failed`);
      for (const t of f) console.log(`   FAIL ${t.name}: ${t.message.slice(0, 300)}`);
    }
    console.log('total', pass, 'passed', fail, 'failed');
  } else console.log(state);
  break;
}
console.log('time', Date.now() - started, 'ms; reads', reads, '; memory', engine.memoryUsedBytes(), engine.wasmMemoryBytes());
