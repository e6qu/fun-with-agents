// The test runner (18.3 step 5): a fixed program that runs in the sandbox's
// JavaScript engine after the TypeScript compiler has been loaded there. It
// runs a project's test files inside the engine, with the modules they import,
// and answers with a JSON report: for each file, its tests in order and how
// each ended, or why the file could not be loaded.
//
// A test file may be written for node:test, mocha, jest, vitest, tape or tap.
// Modules are found as Node finds them (./tests/loader.ts) and turned into
// CommonJS by the compiler's transpileModule. Node's globals and most of its
// built-in modules are there, made in the engine (./tests/): the file system
// is the workspace's, through host calls the host answers from the run's view
// of it; the clock is virtual. Processes, the network and threads are not, and
// importing them fails with the reason.
//
// The host drives the run: it runs the engine's jobs, and when none is left
// and the run is not over, it moves the virtual clock to the next timer and
// fires it (`__fwaNextTimer`, `__fwaFireTimer`), or, with no timer left, fails
// what is waiting (`__fwaAbandon`).

import type { QuickJs } from '@fwa/wasm-tools';
import { EXPECT } from './tests/expect.ts';
import { GLOBALS } from './tests/globals.ts';
import { INTERFACES } from './tests/interfaces.ts';
import { LOADER } from './tests/loader.ts';
import { MOCKS } from './tests/mocks.ts';
import { NODE_ASSERT } from './tests/node-assert.ts';
import { NODE_BUFFER } from './tests/node-buffer.ts';
import { NODE_CRYPTO } from './tests/node-crypto.ts';
import { NODE_EVENTS } from './tests/node-events.ts';
import { NODE_FS } from './tests/node-fs.ts';
import { NODE_PATH } from './tests/node-path.ts';
import { NODE_OS, NODE_PROCESS } from './tests/node-process.ts';
import { NODE_CHILD_PROCESS, NODE_CLUSTER, NODE_WORKER_THREADS } from './tests/node-processes.ts';
import { NODE_CONSOLE, NODE_PERF_HOOKS, NODE_STRING_DECODER, NODE_TIMERS, NODE_TIMERS_PROMISES, NODE_TTY } from './tests/node-small.ts';
import { NODE_QUERYSTRING, NODE_URL } from './tests/node-url.ts';
import { NODE_UTIL } from './tests/node-util.ts';
import { NODE_TEST, RUNNER } from './tests/runner.ts';
import { SANDBOX_CORE } from './tests/sandbox-core.ts';
import { SNAPSHOT } from './tests/snapshot.ts';
import { TAPE } from './tests/tape.ts';

/** Bumped when what the runner reports changes. */
const TEST_RUNNER_REVISION = 5;

/** The built-in modules a test cannot import, and why. */
const REFUSED: Readonly<Record<string, readonly string[]>> = {
  'the sandbox has no network': ['net', 'http', 'https', 'http2', 'dgram', 'dns', 'dns/promises', 'tls'],
  'the sandbox does not run code in a new context': ['vm'],
  'the sandbox\'s engine is not V8': ['v8'],
  'the sandbox has no debugger': ['inspector', 'inspector/promises'],
  'the sandbox has no SQLite for tests': ['sqlite'],
  'it is not yet in the sandbox': [
    'stream', 'stream/promises', 'stream/web', 'stream/consumers', 'zlib', 'readline', 'readline/promises', 'repl',
    'async_hooks', 'diagnostics_channel', 'trace_events', 'wasi', 'domain', 'punycode', 'sea', 'test/reporters',
  ],
};

function refusals(): string {
  return Object.entries(REFUSED)
    .map(([why, names]) => `  sandbox.refuse(${JSON.stringify(names)}, ${JSON.stringify(why)});`)
    .join('\n');
}

/**
 * Evaluates to nothing and leaves behind `__fwaRunTests(root, files)`, an
 * async function whose promise is fulfilled with the report, and the three
 * functions the host drives the clock with.
 */
export const TEST_RUNNER_PROGRAM: string = String.raw`
var __fwaRunTests, __fwaNextTimer, __fwaFireTimer, __fwaAbandon;
(function () {
  'use strict';
  var sandbox = ${SANDBOX_CORE};

  sandbox.define('path', ${NODE_PATH});
  sandbox.define('path/posix', function (require) { return require('path'); });
  sandbox.define('path/win32', function (require) { return require('path').win32; });
  sandbox.define('buffer', ${NODE_BUFFER});
  sandbox.define('events', ${NODE_EVENTS});
  sandbox.define('util', ${NODE_UTIL});
  sandbox.define('util/types', function (require) { return require('util').types; });
  sandbox.define('assert', ${NODE_ASSERT});
  sandbox.define('assert/strict', function (require) { return require('assert').strict; });
  sandbox.define('fs', ${NODE_FS});
  sandbox.define('fs/promises', function (require) { return require('fs').promises; });
  sandbox.define('process', ${NODE_PROCESS});
  sandbox.define('os', ${NODE_OS});
  sandbox.define('url', ${NODE_URL});
  sandbox.define('querystring', ${NODE_QUERYSTRING});
  sandbox.define('crypto', ${NODE_CRYPTO});
  sandbox.define('timers', ${NODE_TIMERS});
  sandbox.define('timers/promises', ${NODE_TIMERS_PROMISES});
  sandbox.define('tty', ${NODE_TTY});
  sandbox.define('perf_hooks', ${NODE_PERF_HOOKS});
  sandbox.define('string_decoder', ${NODE_STRING_DECODER});
  sandbox.define('console', ${NODE_CONSOLE});
  sandbox.define('child_process', ${NODE_CHILD_PROCESS});
  sandbox.define('cluster', ${NODE_CLUSTER});
  sandbox.define('worker_threads', ${NODE_WORKER_THREADS});
  sandbox.define('test', ${NODE_TEST});
${refusals()}

  sandbox.tests = (${RUNNER})(sandbox);
  var mocks = (${MOCKS})(sandbox);
  (${SNAPSHOT})(sandbox);
  (${EXPECT})(sandbox);
  (${INTERFACES})(sandbox, mocks);
  (${TAPE})(sandbox);
  var globals = (${GLOBALS})(sandbox);
  var newLoader = (${LOADER})(sandbox);
  var loader = null;
  sandbox.loader = function () {
    if (loader === null) throw new Error('no test file is loading');
    return loader;
  };

  // vitest's globals give a test its context; mocha's and jest's give a done callback. A package that depends on vitest only gets vitest's.
  function flavorOf(path) {
    try {
      var scope = loader.scopeOf(path);
      if (scope === null) return 'jest';
      var deps = Object.assign({}, scope.json.dependencies, scope.json.devDependencies);
      return deps.vitest !== undefined && deps.jest === undefined && deps.mocha === undefined ? 'vitest' : 'jest';
    } catch (error) {
      return 'jest';
    }
  }

  function resetProcess(path) {
    var process = sandbox.builtin('process');
    process.removeAllListeners();
    process.env = {};
    process.exitCode = undefined;
    sandbox.argv = [process.execPath, path];
    sandbox.file = path;
  }

  __fwaNextTimer = function () { return sandbox.nextTimer(); };
  __fwaFireTimer = function () { return sandbox.fireTimer(); };
  __fwaAbandon = function () { return sandbox.tests.abandon(); };

  __fwaRunTests = async function (root, files) {
    sandbox.root = root;
    globals.install();
    var before = globals.snapshot();
    var report = [];
    for (var i = 0; i < files.length; i++) {
      var path = files[i];
      var file = { path: path, loaded: true, problem: '', tests: [] };
      sandbox.tests.reset();
      sandbox.resetInterfaces();
      resetProcess(path);
      loader = newLoader(root);
      sandbox.installGlobals(flavorOf(path));
      try {
        await sandbox.tests.guard(function () { return loader.entry(path); }, Infinity);
      } catch (error) {
        file.loaded = false;
        file.problem = sandbox.tests.describe(error);
      }
      if (file.loaded) {
        try {
          await sandbox.tests.runAll(file.tests);
        } catch (error) {
          file.tests.push({ name: 'the test runner', outcome: 'Failed', message: sandbox.tests.describe(error) });
        }
      }
      sandbox.flushOutput();
      sandbox.clearTimers();
      sandbox.resetInterfaces();
      globals.restore(before);
      loader = null;
      report.push(file);
    }
    return { revision: ${String(TEST_RUNNER_REVISION)}, files: report };
  };
})();
`;

/** How a run of the program ended, as `driveTests` saw it. */
export type DriveOutcome =
  | { readonly kind: 'Done' }
  | { readonly kind: 'Stuck' }
  | { readonly kind: 'Threw'; readonly message: string }
  | { readonly kind: 'Aborted'; readonly reason: 'Interrupted' | 'OutOfMemory' | 'StackOverflow' };

/**
 * Runs the engine's jobs until `__fwaRunTests` has answered: when nothing can
 * run, the virtual clock moves to the next timer (`advance(ms)` tells the host
 * how far, for `Date.now()`), and with no timer left what is waiting fails.
 * `Stuck` is a run that waits on nothing the runner can fail, which should
 * not happen.
 */
export function driveTests(engine: QuickJs, advance: (ms: number) => void): DriveOutcome {
  for (;;) {
    const jobs = engine.runJobs();
    if (jobs.kind === 'Threw') return { kind: 'Threw', message: `${jobs.error.name}: ${jobs.error.message}` };
    if (jobs.kind !== 'Idle') return { kind: 'Aborted', reason: jobs.kind };
    const state = engine.mainState();
    if (state.kind !== 'Pending') return { kind: 'Done' };
    const next = call(engine, '__fwaNextTimer()');
    if (typeof next === 'object' && next !== null) return next;
    if (typeof next === 'number') {
      advance(next);
      const fired = call(engine, '__fwaFireTimer()');
      if (typeof fired === 'object' && fired !== null) return fired;
      continue;
    }
    const abandoned = call(engine, '__fwaAbandon()');
    if (typeof abandoned === 'object' && abandoned !== null) return abandoned;
    if (abandoned !== true) return { kind: 'Stuck' };
  }
}

function call(engine: QuickJs, code: string): number | boolean | null | DriveOutcome {
  const outcome = engine.evalScript(code, 'drive');
  if (outcome.kind === 'Threw') return { kind: 'Threw', message: `${outcome.error.name}: ${outcome.error.message}` };
  if (outcome.kind !== 'Returned') return { kind: 'Aborted', reason: outcome.kind };
  if (outcome.value.kind !== 'Json') return null;
  const value: unknown = JSON.parse(outcome.value.json);
  return typeof value === 'number' || typeof value === 'boolean' ? value : null;
}
