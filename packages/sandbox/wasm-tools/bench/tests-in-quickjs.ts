/**
 * Measurement for V11 and 18.3 step 5: the repository's own test suites run
 * by the sandbox's test runner, in QuickJS with the TypeScript compiler, the
 * way `run_tests` runs them, but over the files of this checkout.
 *
 *   node packages/sandbox/wasm-tools/bench/tests-in-quickjs.ts <component>/<package> [<component>/<package> ...]
 *
 * It runs every `test/*.test.ts` of the packages named in one engine and
 * prints, for each file, how many tests passed and every failure with its
 * message. The host answers the runner's file calls from this checkout, read
 * only: a test that writes is told the file system is read-only. Every number
 * printed is from this run.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { Millis, WorkspacePath } from '@fwa/core';
import type { EntryInfo, SyncFs, SyncFsResult } from '@fwa/core';
import { QuickJs, compileQuickJs } from '../src/index.ts';
import { TEST_HOST_CALLS, testHostCall } from '../../workspace-host/src/realm/test-files.ts';
import { TEST_RUNNER_PROGRAM, driveTests } from '../../workspace-host/src/realm/test-runner.ts';

const repo = resolve(import.meta.dirname, '../../../..');
const wasm = await compileQuickJs(readFileSync(join(repo, 'packages/sandbox/wasm-tools/dist/quickjs.wasm')));
const ts = readFileSync(createRequire(join(repo, 'package.json')).resolve('typescript/lib/typescript.js'), 'utf8');
const packages = process.argv.slice(2);
const files = packages.flatMap((pkg) => readdirSync(join(repo, 'packages', pkg, 'test')).filter((name) => name.endsWith('.test.ts')).map((name) => `/repo/packages/${pkg}/test/${name}`));
const started = Date.now();
let reads = 0;
let clock = 0;

// The checkout as a read-only view at /repo.
const onDisk = (path: WorkspacePath): string => join(repo, path.slice('/repo'.length));
const infoOf = (path: WorkspacePath): SyncFsResult<EntryInfo> => {
  if (path !== '/' && path !== '/repo' && !path.startsWith('/repo/')) return { ok: false, error: { kind: 'NotFound', path } };
  try {
    const found = path === '/' ? statSync(repo) : statSync(onDisk(path));
    const mtime = Math.floor(found.mtimeMs);
    if (!Millis.is(mtime)) throw new Error('not a time');
    return { ok: true, value: { path, kind: found.isDirectory() ? 'Directory' : 'File', size: found.isDirectory() ? 0 : found.size, mode: found.mode & 0o777, mtime, content: { kind: 'NoContent' } } };
  } catch {
    return { ok: false, error: { kind: 'NotFound', path } };
  }
};
const readOnly = <T>(path: WorkspacePath): SyncFsResult<T> => ({ ok: false, error: { kind: 'ReadOnlyMount', path } });
const checkout: SyncFs = {
  stat: infoOf,
  list: (path) => {
    if (path === '/') {
      const repoPath = WorkspacePath.parse('/repo');
      return repoPath.ok ? { ok: true, value: [infoOf(repoPath.value)].flatMap((entry) => (entry.ok ? [entry.value] : [])) } : { ok: false, error: { kind: 'NotFound', path } };
    }
    const info = infoOf(path);
    if (!info.ok) return info;
    if (info.value.kind !== 'Directory') return { ok: false, error: { kind: 'NotADirectory', path } };
    const entries: EntryInfo[] = [];
    for (const name of readdirSync(onDisk(path)).sort()) {
      const child = WorkspacePath.parse(`${path}/${name}`);
      const childInfo = child.ok ? infoOf(child.value) : undefined;
      if (childInfo?.ok === true) entries.push(childInfo.value);
    }
    return { ok: true, value: entries };
  },
  read: (path, offset, length) => {
    const info = infoOf(path);
    if (!info.ok) return info;
    if (info.value.kind !== 'File') return { ok: false, error: { kind: 'NotAFile', path } };
    return { ok: true, value: new Uint8Array(readFileSync(onDisk(path)).subarray(offset, offset + length)) };
  },
  create: readOnly,
  write: readOnly,
  truncate: readOnly,
  makeDirectory: readOnly,
  remove: readOnly,
  rename: readOnly,
  setMode: readOnly,
  commit: () => undefined,
};

const engine = QuickJs.instantiate(wasm, { memoryBytes: 512 * 1024 * 1024, stackBytes: 256 * 1024 }, {
  shouldInterrupt: () => 'Continue',
  callSync: (name, args) => {
    reads++;
    if (!TEST_HOST_CALLS.includes(name)) return { kind: 'Threw', message: `the test runner has no host call "${name}"` };
    return testHostCall(checkout, name, JSON.parse(args) as string[]);
  },
  callAsync: () => undefined,
  log: (level, text) => process.stderr.write(`[${level}] ${text}\n`),
  nowMs: () => started + clock + reads,
  random: () => Math.random(),
});
const c = engine.evalScript(`${ts}\n;void 0;`, 'typescript.js');
console.log('compiler', c.kind, Date.now() - started, 'ms');
const r = engine.evalScript(TEST_RUNNER_PROGRAM, 'runner.js');
console.log('runner', r.kind, r.kind === 'Threw' ? r.error.message : '');
const s = engine.startAsyncMain(`return await __fwaRunTests('/repo', ${JSON.stringify(files)});`, 'main.js');
console.log('start', s.kind, s.kind === 'Threw' ? s.error.message : '');
for (;;) {
  const driven = driveTests(engine, (ms) => { clock += ms; });
  if (driven.kind !== 'Done') { console.log('drive', driven); break; }
  const state = engine.mainState();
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
console.log('time', Date.now() - started, 'ms; host calls', reads, '; virtual clock', clock, 'ms', '; memory', engine.memoryUsedBytes(), engine.wasmMemoryBytes());
