// The sandbox's test runner (18.3 step 5, V11) on its own: the fixed program
// of test-runner.ts in QuickJS with the TypeScript compiler, reading modules
// from a map of files as the realm reads them from the workspace. What is
// checked is that what Node would report as failed, skipped or not loaded is
// reported so here, and never as passed.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { QuickJs, compileQuickJs } from '@fwa/wasm-tools';
import { testReportCodec } from '../src/realm/test-report.ts';
import { TEST_RUNNER_PROGRAM } from '../src/realm/test-runner.ts';
import { parseJson } from '@fwa/codec';

const FILES: ReadonlyMap<string, string> = new Map([
  ['/repo/broken.ts', "export const value = 1;\nthrow new Error('broken at load');\n"],
  ['/repo/first.test.ts', "import { value } from './broken.ts';\nimport { test } from 'node:test';\ntest('first', () => { void value; });\n"],
  [
    '/repo/second.test.ts',
    "import { value } from './broken.ts';\nimport assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('second', () => { assert.equal(value, undefined); });\n",
  ],
  [
    '/repo/errors.test.ts',
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('an Error as expected needs its message', () => { assert.throws(() => { throw new Error('other'); }, new Error('wanted')); });",
      "test('an Error as expected passes on its message', () => { assert.throws(() => { throw new Error('wanted'); }, new Error('wanted')); });",
      "test('an Error as expected needs its name', () => { assert.throws(() => { throw new TypeError('wanted'); }, new RangeError('wanted')); });",
      "test('a rejection is held to an Error as expected', async () => { await assert.rejects(Promise.reject(new Error('other')), new Error('wanted')); });",
      "test('a pattern is matched against the error as a string', () => { assert.throws(() => { throw new Error('msg'); }, /^msg$/); });",
      "test('a pattern matches the name and the message', () => { assert.throws(() => { throw new TypeError('msg'); }, /^TypeError: msg$/); });",
      "test('a function that throws before it returns a promise is no rejection', async () => { await assert.rejects(() => { throw new Error('sync'); }); });",
    ].join('\n'),
  ],
  [
    '/repo/suites.test.ts',
    [
      "import { describe, it, test } from 'node:test';",
      "describe('skipped by option', { skip: true }, () => { it('inside', () => { throw new Error('ran'); }); });",
      "describe('marked todo', { todo: 'later' }, () => { it('inside', () => { throw new Error('ran'); }); });",
      "describe.skip('skipped by name', () => { describe('nested', () => { test('deep', () => { throw new Error('ran'); }); }); });",
      "describe('runs', () => { it('after', () => {}); });",
    ].join('\n'),
  ],
  [
    '/repo/callbacks.test.ts',
    [
      "import { test } from 'node:test';",
      "test('done with an error fails', (t, done) => { Promise.resolve().then(() => done(new Error('late failure'))); });",
      "test('done with nothing passes', (t, done) => { Promise.resolve().then(() => done()); });",
    ].join('\n'),
  ],
  [
    '/repo/equality.test.ts',
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('boxed numbers differ by their value', () => { assert.deepEqual(new Number(1), new Number(2)); });",
      "test('boxed strings differ by their value', () => { assert.deepEqual(new String('a'), new String('b')); });",
      "test('data views differ by their bytes', () => { assert.deepEqual(new DataView(Uint8Array.of(1).buffer), new DataView(Uint8Array.of(2).buffer)); });",
      "test('array buffers differ by their bytes', () => { assert.deepEqual(Uint8Array.of(1).buffer, Uint8Array.of(2).buffer); });",
      "test('equal ones are equal', () => { assert.deepEqual([new Number(1), new DataView(Uint8Array.of(3).buffer), Uint8Array.of(4).buffer], [new Number(1), new DataView(Uint8Array.of(3).buffer), Uint8Array.of(4).buffer]); });",
    ].join('\n'),
  ],
  ['/repo/async-suite.test.ts', "import { describe, it } from 'node:test';\ndescribe('later', async () => { await Promise.resolve(); it('lost', () => {}); });\n"],
  ['/repo/half.mjs', 'export function half(n) {\n  return n / 2;\n}\n'],
  ['/repo/half.test.mjs', "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { half } from './half.mjs';\ntest('halves', () => { assert.equal(half(4), 2); });\n"],
]);

const ORDER = ['/repo/first.test.ts', '/repo/second.test.ts', '/repo/errors.test.ts', '/repo/suites.test.ts', '/repo/callbacks.test.ts', '/repo/equality.test.ts', '/repo/half.test.mjs', '/repo/async-suite.test.ts'];

async function runAll() {
  const wasm = await compileQuickJs(readFileSync(new URL('../../wasm-tools/dist/quickjs.wasm', import.meta.url)));
  const compiler = readFileSync(createRequire(new URL('../../../../package.json', import.meta.url)).resolve('typescript/lib/typescript.js'), 'utf8');
  const engine = QuickJs.instantiate(
    wasm,
    { memoryBytes: 512 * 1024 * 1024, stackBytes: 256 * 1024 },
    {
      shouldInterrupt: () => 'Continue',
      callSync: (name, argsJson) => {
        const [path] = JSON.parse(argsJson) as [string];
        if (name !== 'read') return { kind: 'Threw', message: `no host call ${name}` };
        const text = FILES.get(path);
        return { kind: 'Returned', json: JSON.stringify(text === undefined ? { kind: 'Unreadable', why: 'it is not there' } : { kind: 'Text', text }) };
      },
      callAsync: () => undefined,
      log: () => undefined,
      nowMs: () => 1_700_000_000_000,
      random: () => 0.5,
    },
  );
  try {
    assert.equal(engine.evalScript(`${compiler}\n;void 0;`, 'typescript.js').kind, 'Returned');
    assert.equal(engine.evalScript(TEST_RUNNER_PROGRAM, 'test-runner.js').kind, 'Returned');
    assert.equal(engine.startAsyncMain(`return await __fwaRunTests('/repo', ${JSON.stringify(ORDER)});`, 'tests.js').kind, 'Started');
    assert.equal(engine.runJobs().kind, 'Idle');
    const state = engine.mainState();
    if (state.kind !== 'Fulfilled' || state.value.kind !== 'Json') assert.fail(`the runner did not answer: ${JSON.stringify(state)}`);
    const report = parseJson(testReportCodec, state.value.json);
    if (!report.ok) assert.fail('the runner answered something that is not a report');
    return report.value;
  } finally {
    engine.dispose();
  }
}

const ran = runAll();

async function file(path: string) {
  const found = (await ran).files.find((entry) => entry.path === path);
  if (found === undefined) assert.fail(`no report for ${path}`);
  return found;
}

test('V11: a module that threw while it loaded is not handed half-made to the next file that imports it', async () => {
  const first = await file('/repo/first.test.ts');
  assert.equal(first.loaded, false);
  assert.match(first.problem, /broken at load/);
  const second = await file('/repo/second.test.ts');
  assert.equal(second.loaded, false, 'the second importer is not given the exports the module made before it threw');
  assert.match(second.problem, /broken at load/);
  assert.deepEqual(second.tests, []);
});

test('V11: assert.throws and assert.rejects match errors as Node does: an Error given as expected by its name and message, a pattern against the error as a string, a synchronous throw as no rejection', async () => {
  const outcomes = (await file('/repo/errors.test.ts')).tests.map((entry) => [entry.name, entry.outcome]);
  assert.deepEqual(outcomes, [
    ['an Error as expected needs its message', 'Failed'],
    ['an Error as expected passes on its message', 'Passed'],
    ['an Error as expected needs its name', 'Failed'],
    ['a rejection is held to an Error as expected', 'Failed'],
    ['a pattern is matched against the error as a string', 'Failed'],
    ['a pattern matches the name and the message', 'Passed'],
    ['a function that throws before it returns a promise is no rejection', 'Failed'],
  ]);
});

test('V11: the tests of a suite skipped or marked todo, by option or by name, are skipped and do not run', async () => {
  const outcomes = (await file('/repo/suites.test.ts')).tests.map((entry) => [entry.name, entry.outcome]);
  assert.deepEqual(outcomes, [
    ['skipped by option > inside', 'Skipped'],
    ['marked todo > inside', 'Skipped'],
    ['skipped by name > nested > deep', 'Skipped'],
    ['runs > after', 'Passed'],
  ]);
});

test('V11: a test that takes a done callback ends when it is called, and fails with the error it is given', async () => {
  const tests = (await file('/repo/callbacks.test.ts')).tests;
  assert.deepEqual(
    tests.map((entry) => [entry.name, entry.outcome]),
    [
      ['done with an error fails', 'Failed'],
      ['done with nothing passes', 'Passed'],
    ],
  );
  assert.match(tests[0]?.message ?? '', /late failure/);
});

test('V11: assert.deepEqual compares boxed primitives by their value and buffers and data views by their bytes', async () => {
  const outcomes = (await file('/repo/equality.test.ts')).tests.map((entry) => [entry.name, entry.outcome]);
  assert.deepEqual(outcomes, [
    ['boxed numbers differ by their value', 'Failed'],
    ['boxed strings differ by their value', 'Failed'],
    ['data views differ by their bytes', 'Failed'],
    ['array buffers differ by their bytes', 'Failed'],
    ['equal ones are equal', 'Passed'],
  ]);
});

test('V11: a suite whose body is async is refused when its file loads, not left to register tests no one runs', async () => {
  const suite = await file('/repo/async-suite.test.ts');
  assert.equal(suite.loaded, false);
  assert.match(suite.problem, /async/);
});

test('V11: an .mjs test file and the .mjs modules it imports load as .js ones do, not as ES modules the engine cannot link (found by the reach study)', async () => {
  const half = await file('/repo/half.test.mjs');
  assert.equal(half.problem, '');
  assert.deepEqual(
    half.tests.map((entry) => [entry.name, entry.outcome]),
    [['halves', 'Passed']],
  );
});
