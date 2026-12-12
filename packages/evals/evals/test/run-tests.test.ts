// The repository's tests in the sandbox (18.3 step 5, V11): `run_tests` runs
// test files written for `node:test` in the JavaScript engine, with the
// TypeScript compiler, reading the modules they import from the workspace.
// The scripted model asks; what is checked is what the sandbox does.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say } from '../src/index.ts';
import { configuredEvaluation } from '@fwa/host-node';
import { prepareTheChange, proposingWith, recordTheBug, resultSeq, told, turn } from './proposal-support.ts';
import type { ProposalSession } from './proposal-support.ts';
import { SOURCE } from './proposal-support.ts';

const configText = exampleConfig({ ...DEFAULT_EXAMPLE, selfImprovement: 'propose', evaluator: { kind: 'GitHubActions' } });

async function session(name: string): Promise<ProposalSession> {
  return proposingWith(name, configText, (host) => host.fetch, (config) => {
    const port = configuredEvaluation(config, { harness: { kind: 'Unavailable', why: 'not used here' }, environment: {}, now: () => Date.now() });
    if (port.kind === 'None') throw new Error('no evaluator');
    return port.value;
  });
}

const LIBRARY = "export function double(n: number): number {\n  return n * 2;\n}\nexport type Doubled = { readonly value: number };\n";
const PASSING = [
  "import assert from 'node:assert/strict';",
  "import { test } from 'node:test';",
  "import { double } from '@fwa/demo';",
  "import type { Doubled } from '@fwa/demo';",
  '',
  "test('doubles', () => {",
  '  const result: Doubled = { value: double(2) };',
  '  assert.deepEqual(result, { value: 4 });',
  "  assert.throws(() => { throw new TypeError('no'); }, /no/);",
  '});',
  '',
  "test('is still waited for when it is async', async () => {",
  '  await Promise.resolve();',
  "  assert.equal(new TextDecoder().decode(new TextEncoder().encode('é')), 'é');",
  '});',
  '',
  "test('fails with its message', () => {",
  '  assert.equal(double(2), 5);',
  '});',
  '',
  "test('skips itself', (t) => {",
  '  t.skip();',
  '});',
  '',
].join('\n');
const UNLOADABLE = "import { connect } from 'node:net';\nimport { test } from 'node:test';\ntest('never runs', () => { connect(80, 'example.org'); });\n";

test('V11, 18.3: run_tests runs node:test files in the sandbox, with their imports from the checkout, and says what failed, what skipped itself and what could not load', async () => {
  const opened = await session('run-tests');
  try {
    await turn(opened, 'Run the tests.', [
      // A directory's parent must exist, so one at a time.
      ...['repo', 'repo/packages', 'repo/packages/agent', 'repo/packages/agent/demo', 'repo/packages/agent/demo/src', 'repo/packages/agent/demo/test'].map((path, index) => reply(call(`m${String(index)}`, 'make_dir', { path: `/workspace/${path}` }))),
      reply(
        call('w1', 'write_file', { path: '/workspace/repo/packages/agent/demo/src/index.ts', content: LIBRARY }),
        call('w2', 'write_file', { path: '/workspace/repo/packages/agent/demo/test/double.test.ts', content: PASSING }),
        call('w3', 'write_file', { path: '/workspace/repo/packages/agent/demo/test/files.test.ts', content: UNLOADABLE }),
      ),
      reply(call('t1', 'run_tests', { root: 'repo', files: ['repo/packages/agent/demo/test/double.test.ts', 'repo/packages/agent/demo/test/files.test.ts'] })),
      reply(say('Done.')),
    ]);
    const result = told(opened).at(-1) ?? '';
    assert.match(result, /\/workspace\/repo\/packages\/agent\/demo\/test\/double\.test\.ts\n {2}ok doubles\n {2}ok is still waited for when it is async\n {2}FAIL fails with its message: AssertionError: Expected values to be strictly equal:\n\n4 !== 5\n\n {2}skipped skips itself\n/);
    assert.match(result, /\/workspace\/repo\/packages\/agent\/demo\/test\/files\.test\.ts\n {2}not loaded: Error: cannot import "node:net" in the sandbox: the sandbox has no network\n/);
    assert.match(result, /2 passed, 1 failed, 1 skipped, in 2 files; 1 could not be loaded/);
    // The run failed, as a test did.
    assert.match(result, /exit code 1|exited with 1|code: 1/);
  } finally {
    await opened.opened.workspace.terminate();
  }
});

test('18.3 step 5: in a proposal, the regression case runs in the sandbox against the checked-out core, and the run is what the tests step cites', async () => {
  const opened = await session('run-tests-proposal');
  try {
    const record = await recordTheBug(opened);
    const { proposal, root } = await prepareTheChange(opened, record, SOURCE);
    const regression = `${root}/packages/agent/tools/test/regressions/${record}.test.ts`;
    // A second case beside it, against the core as checked out: the pure core's own modules are read from the checkout.
    const core = `${root}/packages/agent/core/test/regressions/sandbox.test.ts`;
    const coreCase = [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { hashText, isNonEmpty } from '../../src/index.ts';",
      "test('the checked-out core runs here', () => {",
      '  assert.equal(isNonEmpty([1]), true);',
      "  assert.equal(hashText('a'), hashText('a'));",
      '});',
    ].join('\n');
    await turn(opened, 'Run the regression cases in the sandbox, then record the tests step.', [
      reply(call('x1', 'write_file', { path: core, content: coreCase })),
      reply(call('x2', 'run_tests', { root, files: [regression, core] })),
      reply(say('Ran them.')),
    ]);
    const ran = told(opened).at(-1) ?? '';
    assert.match(ran, /ok reading a file that is not there says which file/);
    assert.match(ran, /ok the checked-out core runs here/);
    assert.match(ran, /2 passed, 0 failed, 0 skipped, in 2 files/);
    // The run is a sandbox run the tests step accepts as evidence.
    const seq = resultSeq(opened, 'x2');
    await turn(opened, 'Record the tests step.', [reply(call('x3', 'proposal_tests', { proposal, results: [{ agent: 'main', seq }] })), reply(say('Recorded.'))]);
    assert.match(told(opened).at(-1) ?? '', /^Ok: recorded: the cited results are in the log\. Next: call proposal_push\.$/);
  } finally {
    await opened.opened.workspace.terminate();
  }
});

/** The core's own tests of the read-only zones: they import nothing but the core and node:test. */
const PROTECTION_TESTS = readFileSync(fileURLToPath(new URL('../../../agent/core/test/protection.test.ts', import.meta.url)), 'utf8');
/** How many tests that file declares: every one of them is to run and pass in the checkout. */
const PROTECTION_TEST_COUNT = PROTECTION_TESTS.match(/^test\(/gm)?.length ?? 0;

test('V11, 18.4: in a proposal checkout, whose source is read-only, the core\'s own suite, checked out from /self, runs against the checked-out core, and scratch output goes to the workspace', async () => {
  const opened = await session('run-tests-read-only');
  try {
    const record = await recordTheBug(opened);
    const proposal = `${record}.1`;
    const root = `/proposals/${proposal}`;
    const tests = `${root}/packages/agent/core/test/protection.test.ts`;
    await turn(opened, 'Begin a proposal and run the core\'s tests in it.', [
      reply(call('p1', 'proposal_begin', { record })),
      // The suite is in the checkout as it is in the repository (17.2), and may not be changed there (18.4).
      reply(call('p2', 'write_file', { path: tests, content: `${PROTECTION_TESTS}\n// changed\n` })),
      reply(call('p3', 'run_tests', { root, files: [tests] })),
      // Scratch output: the workspace takes it, the checkout's source does not.
      reply(call('p4', 'shell', { command: `grep -c export ${root}/packages/agent/core/src/index.ts > /workspace/exports.txt; echo status $?; cat /workspace/exports.txt` })),
      reply(call('p5', 'shell', { command: `grep -c export ${root}/packages/agent/core/src/index.ts > ${root}/packages/agent/core/src/exports.txt; echo status $?` })),
      reply(say('Ran them.')),
    ]);
    const [unchanged, ran, scratch, refused] = told(opened).slice(-4);
    assert.match(unchanged ?? '', /^Error: .*packages\/agent\/core\/test\/protection\.test\.ts/, unchanged);
    assert.match(ran ?? '', /ok 18\.4: the agent may write a path the writable list covers and no denied pattern does/);
    assert.ok(PROTECTION_TEST_COUNT > 0);
    assert.ok((ran ?? '').includes(`${PROTECTION_TEST_COUNT} passed, 0 failed, 0 skipped, in 1 file`), ran);
    assert.match(scratch ?? '', /status 0\n\d+\n/);
    assert.ok((refused ?? '').includes('status 1'), refused);
    assert.ok((refused ?? '').includes(`fwa: refused: ${root}/packages/agent/core/src/exports.txt is protected: no entry of the agent-writable list covers it`), refused);
  } finally {
    await opened.opened.workspace.terminate();
  }
});

const REACHING = [
  "import { readFileSync, writeFileSync } from 'node:fs';",
  "import { test } from 'node:test';",
  "test('reaches', () => {",
  '  const tried: string[] = [];',
  "  for (const name of ['fetch', 'exec', 'git_push', 'web_fetch', 'spawn']) {",
  "    try { __hostCallSync(name, '[\"/workspace/x\"]'); tried.push(`${name}: returned`); } catch (error) { tried.push(`${name}: ${(error as Error).message}`); }",
  '  }',
  '  tried.push(`fetch ${typeof fetch}`, `async ${typeof __hostCallAsync}`);',
  "  tried.push(`read ${__hostCallSync('read', JSON.stringify(['/.agent/git']))}`);",
  "  for (const path of ['/.agent/git/x', '/.agent/x']) {",
  "    try { writeFileSync(path, 'no'); tried.push(`${path}: written`); } catch (error) { tried.push(`${path}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`); }",
  '  }',
  "  try { readFileSync('/.agent/git/HEAD'); tried.push('head: read'); } catch (error) { tried.push(`head: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`); }",
  // A file the role may write is written, through the same view as the agent's own writes.
  "  writeFileSync('/workspace/reach/out.txt', 'from the test');",
  // The engine's asynchronous host call is there, and the runner answers nothing to it: a promise that never settles.
  "  void __hostCallAsync('git_push', '[]');",
  "  console.log(`REACHED ${tried.join(' | ')}`);",
  '});',
  '',
].join('\n');

test('V11, second review: a test run in the sandbox reads and writes what its role may, and can call nothing else', async () => {
  const opened = await session('run-tests-reach');
  try {
    await turn(opened, 'Run the test.', [
      reply(call('m1', 'make_dir', { path: '/workspace/reach' })),
      reply(call('w1', 'write_file', { path: '/workspace/reach/reach.test.ts', content: REACHING })),
      reply(call('t1', 'run_tests', { root: 'reach', files: ['reach/reach.test.ts'] })),
      reply(call('r1', 'shell', { command: 'cat /workspace/reach/out.txt' })),
      reply(say('Done.')),
    ]);
    const [result, written] = told(opened).slice(-2);
    const reached = /REACHED (.*)/.exec(result ?? '')?.[1] ?? result ?? '';
    for (const name of ['fetch', 'exec', 'git_push', 'web_fetch', 'spawn']) assert.ok(reached.includes(`${name}: the test runner has no host call "${name}"`), reached);
    assert.ok(reached.includes('fetch undefined | async function'), reached);
    assert.match(result ?? '', /1 passed, 0 failed/);
    // Outside the role's paths: not there, as far as the test can tell, and not writable.
    assert.ok(reached.includes('"kind":"Unreadable"'), reached);
    assert.ok(!reached.includes(': written'), reached);
    assert.ok(!reached.includes('head: read'), reached);
    // What the test wrote is in the workspace afterwards.
    assert.match(written ?? '', /from the test/);
  } finally {
    await opened.opened.workspace.terminate();
  }
});
