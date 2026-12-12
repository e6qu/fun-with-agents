// The reach study's pure parts (reports/How much real code the sandbox can
// work on.md): which blocker a failure message points to, what a
// repository's outcome is, how blockers rank, and the readers of what
// unittest, a wheel's METADATA and the repository list say. The study
// itself needs the network, so it is run by hand (`pnpm run reach`), not
// here.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { blockerOf, outcomeOf, passRate, rankBlockers, reclassified, requiredDistributions, summarise } from '../src/reach/pure/classify.ts';
import { parsePytestSummary, parseRepositoryList, parseTestReport } from '../src/reach/pure/codecs.ts';
import { globToRegExp } from '../src/reach/pure/glob.ts';
import { headline } from '../src/reach/pure/report.ts';
import type { BlockerId, Counts, Failure, RepositoryResult } from '../src/reach/pure/types.ts';
import { parseUnittestOutput } from '../src/reach/pure/unittest.ts';

const NONE: Counts = { files: 0, filesBroken: 0, filesUnrun: 0, passed: 0, failed: 0, errors: 0, skipped: 0, xfailed: 0, xpassed: 0 };

function file(message: string): Failure {
  return { scope: 'File', where: 'tests/test_x.py', message };
}

test('a failure message names the blocker it points to', () => {
  const cases: readonly (readonly [string, BlockerId])[] = [
    ["ModuleNotFoundError: No module named 'freezegun'", 'PackageNotInLock'],
    ["ModuleNotFoundError: No module named 'ujson'", 'NeedsCompile'],
    ["ModuleNotFoundError: No module named 'attr._version_info'", 'GeneratedVersionFile'],
    ["E   ImportError: cannot import name 'dumps' from 'ujson.lib' (unknown location)", 'NeedsCompile'],
    ["E   ImportError: hypothesis is a required dependency to run the SymPy test suite.", 'PackageNotInLock'],
    ["pytest.PytestConfigWarning: Failed to import filter module 'trio': ignore: trio.MultiError", 'PackageNotInLock'],
    ['importlib.metadata.PackageNotFoundError: No package metadata was found for humanize', 'NoPackageMetadata'],
    ["RuntimeError: can't start new thread", 'Threads'],
    ['OSError: [Errno 138] emscripten does not support processes.', 'Subprocesses'],
    ["RuntimeError: the sandbox runs no event loop: asyncio's callbacks would run after the program has ended", 'EventLoop'],
    ['zoneinfo._common.ZoneInfoNotFoundError: "No time zone found with key UTC."', 'TimeZoneData'],
    ["AttributeError: module 'signal' has no attribute 'setitimer'. Did you mean: 'getitimer'?", 'Signals'],
    ["fixture 'benchmark' not found", 'PytestPluginMissing'],
    ["FixtureLookupError: ('httpbin', <SubRequest 'httpbin'>)", 'PytestPluginMissing'],
    ['E   NotImplementedError: unsupported platform', 'Platform'],
    ['Unknown config option: timeout', 'PytestPluginMissing'],
    ["PermissionError: [Errno 63] Operation not permitted: '/workspace/a' -> '/workspace/b'", 'Symlinks'],
    ['FileNotFoundError: [Errno 44] No such file or directory', 'UnlinkedOpenFile'],
    ['the process was ended: it exceeded its time limit', 'TimeLimit'],
    ["the remote's answer is larger than the limit of 10485760 bytes", 'GitPackLimit'],
    ['hooks of node:test are not supported in the sandbox', 'NodeTestHooks'],
    ['SyntaxError: import.meta only valid in module code', 'EsModuleOnly'],
    ['Error: cannot import "node:process" in the sandbox: only relative paths, @fwa/<package>, node:test and node:assert are there', 'NodeBuiltin'],
    ['Error: cannot import "fs" in the sandbox: only relative paths, @fwa/<package>, node:test and node:assert are there', 'NodeBuiltin'],
    ['Error: cannot import "tap" in the sandbox: only relative paths, @fwa/<package>, node:test and node:assert are there', 'OtherTestRunner'],
    ['Error: cannot import "#ansi-styles" in the sandbox: only relative paths, @fwa/<package>, node:test and node:assert are there', 'NpmPackage'],
    ['Error: cannot import /workspace/repo/lib/marked.esm.js: it is not there, or not readable by this role', 'NeedsBuildStep'],
    ['Error: cannot import /workspace/repo/classes/range: it is not there, or not readable by this role', 'ModuleResolution'],
    ['Error: cannot import /workspace/repo/src/parse.js: it is not there, or not readable by this role', 'ModuleResolution'],
    ['Error: cannot import /workspace/repo/acorn: it is not a file', 'ModuleResolution'],
    ["ReferenceError: 'describe' is not defined", 'OtherTestRunner'],
    ["ReferenceError: 'Buffer' is not defined", 'NodeGlobal'],
    ['AssertionError: assert 1 == 2', 'TestFailure'],
    // What the test runner says when it resolves packages and has Node's built-ins.
    ['Error: cannot import "node:child_process" in the sandbox: the sandbox has no processes', 'Subprocesses'],
    ['Error: cannot import "node:http" in the sandbox: the sandbox has no network for tests', 'Sockets'],
    ['Error: cannot import "node:worker_threads" in the sandbox: the sandbox has no threads', 'Threads'],
    ['Error: child_process.exec() is not available in the sandbox: the sandbox has no processes', 'Subprocesses'],
    ['Error: worker_threads.Worker is not available in the sandbox: the sandbox has no threads', 'Threads'],
    ['Error: cannot import "node:zlib" in the sandbox: it is not yet in the sandbox', 'NodeBuiltin'],
    ['Error: crypto.generateKeyPairSync is not available in the sandbox: only hashes', 'NodeBuiltin'],
    ['Error: vi.useFakeTimers() is not available in the sandbox: timers run on the virtual clock', 'NodeTestFeature'],
    ['Error: vi.setConfig() is not available in the sandbox: not yet in the sandbox; pass a timeout to the test instead', 'NodeTestFeature'],
    ['Error: expect(...).toMatchSnapshot() is not available in the sandbox: the sandbox keeps no snapshot files', 'NodeTestFeature'],
    ['Error: cannot import "ansi-styles" from /workspace/repo/source/index.js: there is no node_modules/ansi-styles in /workspace/repo/source or any directory above it', 'NpmPackage'],
    ['Error: cannot import "qunit" from /workspace/repo/test/index.js: there is no node_modules/qunit in /workspace/repo/test or any directory above it', 'OtherTestRunner'],
    ['Error: cannot import "dep/x" from /workspace/repo/a.js: the package at /workspace/repo/node_modules/dep does not export "./x" for the conditions node, import, default', 'ModuleResolution'],
    ['Error: cannot require /workspace/repo/a.mjs from /workspace/repo/b.js: it, or a module it imports, has top-level await; import it instead', 'EsModuleOnly'],
    ["ReferenceError: 'ReadableStream' is not defined", 'NodeGlobal'],
    ['Error: cannot import /workspace/repo/acorn: it is a directory: its package.json main /workspace/repo/acorn/dist/acorn.js is not there, and it has no index file', 'NeedsBuildStep'],
    ['Error: cannot import /workspace/repo: the package: its package.json main /workspace/repo/dayjs.min.js is not there, and it has no index file', 'NeedsBuildStep'],
    ['Error: cannot import /workspace/repo/validator: it is not there (nor with .js, .mjs, .cjs, .json, .ts, .tsx, .mts, .cts, .jsx, nor as a directory)', 'NeedsBuildStep'],
    ['Error: cannot import /workspace/repo/packages/zod/v4/index.js: it is not there', 'NeedsBuildStep'],
  ];
  for (const [message, blocker] of cases) assert.equal(blockerOf(file(message), ['ujson', 'attr']), blocker, message);
  assert.equal(blockerOf({ scope: 'File', where: 'test/a.test.mjs', message: "SyntaxError: expecting '('" }, []), 'EsModuleOnly');
  assert.equal(blockerOf({ scope: 'File', where: 'test/a.test.js', message: "SyntaxError: expecting '('" }, []), 'TestFailure');
});

test('failures are grouped by blocker, the largest first', () => {
  const failures = [file("No module named 'a'"), file("No module named 'b'"), file('AssertionError'), file("can't start new thread")];
  const grouped = summarise(failures, []);
  assert.deepEqual(
    grouped.map((blocked) => [blocked.blocker, blocked.count]),
    [
      ['PackageNotInLock', 2],
      ['TestFailure', 1],
      ['Threads', 1],
    ],
  );
  assert.equal(grouped[0]?.example, "tests/test_x.py: No module named 'a'");
});

test('a repository works only when every file ran and nothing failed', () => {
  assert.equal(outcomeOf({ ...NONE, files: 3, passed: 10, skipped: 2, xfailed: 1 }), 'Works');
  assert.equal(outcomeOf({ ...NONE, files: 3, passed: 10, failed: 1 }), 'Partial');
  assert.equal(outcomeOf({ ...NONE, files: 3, passed: 10, filesBroken: 1 }), 'Partial');
  assert.equal(outcomeOf({ ...NONE, files: 3, passed: 10, filesUnrun: 1 }), 'Partial');
  assert.equal(outcomeOf({ ...NONE, files: 3, failed: 4 }), 'Blocked');
  assert.equal(passRate({ ...NONE, passed: 2, failed: 1, skipped: 5 }), 66);
  assert.equal(passRate(NONE), 0);
});

function result(name: string, blockers: readonly (readonly [BlockerId, number])[]): RepositoryResult {
  return {
    name,
    commit: '0'.repeat(40),
    group: 'PurePython',
    ci: 'pytest',
    command: 'pytest',
    bringIn: { kind: 'GitFetch', ms: 1, files: 1 },
    outcome: 'Partial',
    pass: { install: { installed: [], missing: [], ms: 0 }, counts: { ...NONE, files: 1, passed: 1 }, failures: [], runs: 1, ms: 1 },
    blockers: blockers.map(([blocker, count]) => ({ blocker, count, example: '' })),
    whatIf: { kind: 'NotRun' },
    peakMemoryMiB: 1,
    ms: 1,
  };
}

test('blockers rank by how many repositories they stop something in', () => {
  const ranked = rankBlockers([
    result('a/one', [
      ['TestFailure', 9],
      ['Threads', 1],
    ]),
    result('a/two', [
      ['PackageNotInLock', 5],
      ['Threads', 2],
    ]),
    result('a/three', [['PackageNotInLock', 1]]),
  ]);
  assert.deepEqual(
    ranked.map((entry) => [entry.blocker, entry.repositories.length, entry.first.length, entry.count]),
    [
      ['PackageNotInLock', 2, 2, 6],
      ['Threads', 2, 1, 3],
      ['TestFailure', 1, 0, 9],
    ],
  );
  const counts = headline([result('a/one', []), { ...result('a/two', []), outcome: 'Works' }, { ...result('a/three', []), outcome: 'Blocked' }]);
  assert.deepEqual([counts.works, counts.partial, counts.blocked], [1, 1, 1]);
});

test('blockers are worked out again from the failures, the git_fetch refusal first', () => {
  const gathered: RepositoryResult = {
    ...result('a/one', [['TestFailure', 1]]),
    bringIn: { kind: 'Imported', ms: 1, files: 1, gitFetch: "the remote's answer is larger than the limit of 10485760 bytes" },
    pass: { install: { installed: [], missing: [], ms: 0 }, counts: { ...NONE, files: 1, passed: 1 }, failures: [file("No module named 'one'"), file("No module named 'six'")], runs: 1, ms: 1 },
  };
  const again = reclassified(gathered, { kind: 'Pytest', paths: ['tests'], pythonPath: ['.'], requirements: [], modules: ['one'] });
  assert.deepEqual(
    again.blockers.map((blocked) => [blocked.blocker, blocked.count]),
    [
      ['GitPackLimit', 1],
      ['NeedsCompile', 1],
      ['PackageNotInLock', 1],
    ],
  );
});

test("unittest's output is read back: the summary and each failure's last line", () => {
  const output = [
    '======================================================================',
    'ERROR: test_a (app.tests.T.test_a)',
    '----------------------------------------------------------------------',
    'Traceback (most recent call last):',
    '  File "x.py", line 1, in test_a',
    "RuntimeError: can't start new thread",
    '',
    '======================================================================',
    'FAIL: test_b (app.tests.T.test_b)',
    '----------------------------------------------------------------------',
    'Traceback (most recent call last):',
    'AssertionError: 1 != 2',
    '',
    '----------------------------------------------------------------------',
    'Ran 12 tests in 0.5s',
    '',
    'FAILED (failures=1, errors=1, skipped=3, expected failures=1)',
  ].join('\n');
  const read = parseUnittestOutput(output);
  assert.equal(read.finished, true);
  assert.deepEqual([read.ran, read.failures, read.errors, read.skipped, read.expectedFailures], [12, 1, 1, 3, 1]);
  assert.deepEqual(read.problems, [
    { where: 'test_a (app.tests.T.test_a)', message: "RuntimeError: can't start new thread" },
    { where: 'test_b (app.tests.T.test_b)', message: 'AssertionError: 1 != 2' },
  ]);
  assert.equal(parseUnittestOutput('Traceback\nKeyboardInterrupt').finished, false);
});

test("a wheel's requirements keep those for CPython 3.14 without extras", () => {
  const metadata = [
    'Name: example',
    'Requires-Dist: python-dateutil>=2.7',
    'Requires-Dist: tomli; python_version < "3.11"',
    'Requires-Dist: colorama; sys_platform == "win32"',
    'Requires-Dist: pytest; extra == "test"',
    'Requires-Dist: typing_extensions (>=4); python_version >= "3.8"',
  ].join('\n');
  assert.deepEqual(requiredDistributions(metadata), ['python-dateutil', 'typing_extensions']);
});

test('globs match the paths the repository list names', () => {
  assert.equal(globToRegExp('test/**/*.js').test('test/a.js'), true);
  assert.equal(globToRegExp('test/**/*.js').test('test/x/y/a.js'), true);
  assert.equal(globToRegExp('test/*.js').test('test/x/a.js'), false);
  assert.equal(globToRegExp('test/_*').test('test/_helper.js'), true);
  assert.equal(globToRegExp('test/fixtures/**').test('test/fixtures/a/b.js'), true);
  assert.equal(globToRegExp('a.b?').test('axbc'), false);
});

test('the committed repository list parses, and pins every repository to a full commit', () => {
  const text = readFileSync(new URL('../reach/repositories.json', import.meta.url), 'utf8');
  const list = parseRepositoryList(text);
  assert.ok(list.ok, list.ok ? '' : list.error);
  const repositories = list.value.repositories;
  assert.ok(repositories.length >= 30 && repositories.length <= 50, `${repositories.length} repositories`);
  assert.equal(new Set(repositories.map((repository) => repository.name)).size, repositories.length);
  for (const repository of repositories) {
    assert.match(repository.commit, /^[0-9a-f]{40}$/, repository.name);
    assert.equal(repository.remote, `https://github.com/${repository.name}`);
  }
});

test("the readers of pytest's summary and run_tests' report refuse what they do not know", () => {
  assert.equal(parsePytestSummary('{"surprise": 1}').ok, false);
  // What the tests print follows the report, braces and all.
  const report = parseTestReport('exit code 1\nreturned: {"revision":3,"files":[{"path":"t.test.ts","loaded":true,"problem":"","tests":[{"name":"a","outcome":"Passed","message":""}]}]}\nstdout:\n{ a: 1 }\n');
  assert.ok(report.ok, report.ok ? '' : report.error);
  assert.equal(report.value[0]?.tests[0]?.outcome, 'Passed');
});
