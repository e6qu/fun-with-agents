// The test runner's core (18.3 step 5): a tree of suites and tests built as
// a file loads, then run in order with their hooks. Every interface registers
// into the same tree: node:test, the mocha, jest and vitest functions, and
// tape. What differs between them is how a test is called (a done callback,
// mocha's `this`, vitest's context), how long it may take, and whether `only`
// leaves the other tests out.
//
// A suite whose body is async is built after the file loads, with the suite as
// the one tests are added to while its body runs, so a test it adds after an
// await lands in it and not in the next file. A test, hook or suite body that
// waits on something that never comes is failed when nothing else can run; one
// that takes longer than its timeout on the virtual clock is failed then.

/** An expression: `function (sandbox)` returning the runner's core, `sandbox.tests`. */
export const RUNNER: string = String.raw`function (sandbox) {
  var NEVER = 'the test waits on something that never comes: a promise that is never settled, a done callback that is never called, or a host call the sandbox does not make';
  var DEFAULT_TIMEOUT = { node: Infinity, jest: 5000, vitest: 5000, tape: Infinity };

  function SkipSignal(reason) { this.reason = reason === undefined ? '' : String(reason); }
  function thenable(value) { return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function'; }
  function isAsyncFunction(fn) { return typeof fn === 'function' && Object.prototype.toString.call(fn) === '[object AsyncFunction]'; }
  function describe(error) {
    if (error instanceof Error) return (error.name ? error.name + ': ' : '') + error.message;
    if (error !== null && typeof error === 'object' && typeof error.message === 'string') return (typeof error.name === 'string' ? error.name + ': ' : '') + error.message;
    return 'threw ' + sandbox.inspect(error);
  }

  // --- the tree --------------------------------------------------------------------------

  function newSuite(name, parent, flavor, options) {
    return { kind: 'suite', name: name, parent: parent, flavor: flavor, children: [], hooks: { before: [], after: [], beforeEach: [], afterEach: [] },
      skip: options.skip === true || typeof options.skip === 'string' || options.todo === true || typeof options.todo === 'string',
      only: options.only === true, timeout: options.timeout, build: null, buildThis: undefined, pending: null, failed: null };
  }
  var root;
  var current;
  var phase;
  var running = null;
  var stray = [];
  var guards = [];
  var fileRetries = 0;

  function fullName(node) {
    var names = [];
    for (var at = node; at !== null && at.parent !== null; at = at.parent) names.unshift(at.name);
    return names.join(' > ');
  }
  function inSkipped(node) {
    for (var at = node; at !== null; at = at.parent) if (at.skip) return true;
    return false;
  }

  function reset() {
    root = newSuite('', null, 'node', {});
    current = root;
    phase = 'load';
    running = null;
    stray = [];
    guards = [];
    fileRetries = 0;
  }
  reset();

  function addTest(flavor, name, fn, options) {
    if (phase === 'run' && current === root && running !== null) throw new Error('a test registered further tests while it ran, which is not supported in the sandbox: use t.test() for a subtest in node:test');
    var test = { kind: 'test', name: String(name), parent: current, flavor: flavor, fn: fn,
      skip: options.skip === true || typeof options.skip === 'string' || options.todo === true || typeof options.todo === 'string' || typeof fn !== 'function',
      only: options.only === true, timeout: options.timeout, fails: options.fails === true, retries: options.retry || 0, run: options.run };
    current.children.push(test);
    return test;
  }
  function addSuite(flavor, name, body, options, self) {
    if (phase === 'run' && running !== null) throw new Error('a test registered a suite while it ran, which is not supported in the sandbox');
    var suite = newSuite(String(name), current, flavor, options);
    current.children.push(suite);
    if (typeof body !== 'function') { suite.skip = true; return suite; }
    var context = self === undefined ? undefined : self(suite);
    if (isAsyncFunction(body)) {
      suite.build = body;
      suite.buildThis = context;
      return suite;
    }
    var outer = current;
    current = suite;
    try {
      var result = body.call(context);
      if (thenable(result)) suite.pending = result;
    } finally {
      current = outer;
    }
    return suite;
  }
  function addHook(flavor, kind, fn, options) {
    if (typeof fn !== 'function') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "fn" argument must be of type function. Received ' + sandbox.describeType(fn));
    var hook = { fn: fn, flavor: flavor, timeout: options && options.timeout };
    if (phase === 'run' && running !== null && running.subHooks !== undefined) { running.subHooks[kind].push(hook); return; }
    current.hooks[kind].push(hook);
  }

  // --- waiting for a test, a hook or a body ----------------------------------------------

  function timeoutError(ms) {
    var error = new Error('Timeout of ' + ms + 'ms exceeded: it did not end in that time, on the run\'s virtual clock');
    error.code = 'ERR_TEST_TIMEOUT';
    return error;
  }
  // Runs start(g) and settles when its result settles, g.resolve or g.reject is called, the timeout passes or the run is abandoned.
  function guard(start, timeout) {
    return new Promise(function (resolve, reject) {
      var g = { settled: false, timer: null, ms: timeout };
      function finish() {
        g.settled = true;
        if (g.timer !== null) sandbox.timers.clearTimeout(g.timer);
        var at = guards.indexOf(g);
        if (at >= 0) guards.splice(at, 1);
      }
      g.resolve = function (value) { if (g.settled) return; finish(); resolve(value); };
      g.reject = function (error) { if (g.settled) return; finish(); reject(error); };
      g.setTimeout = function (ms) {
        if (g.timer !== null) sandbox.timers.clearTimeout(g.timer);
        g.timer = null;
        g.ms = ms;
        if (ms > 0 && ms < Infinity) g.timer = sandbox.timers.setTimeout(function () { g.reject(timeoutError(ms)); }, ms);
      };
      guards.push(g);
      g.setTimeout(timeout);
      try {
        var result = start(g);
        if (thenable(result)) result.then(g.resolve, g.reject);
        else if (!g.waitsForDone) g.resolve(result);
      } catch (error) {
        g.reject(error);
      }
    });
  }
  sandbox.onUncaught = function (error) {
    if (guards.length > 0) guards[guards.length - 1].reject(error);
    else stray.push(error);
  };
  // Called by the host when nothing can run and no timer is left: fails what is waiting. False if nothing is.
  function abandon() {
    if (guards.length === 0) return false;
    var error = new Error(NEVER);
    error.code = 'ERR_TEST_NEVER_ENDS';
    guards[guards.length - 1].reject(error);
    return true;
  }

  // Calls a test or hook as its interface does, with g to end it early.
  function invoke(fn, flavor, context, self, g, isHook) {
    if (flavor === 'node' && fn.length >= 2) return withDone(g, function (done) { return fn.call(self, context, done); });
    if (flavor === 'jest' && fn.length >= 1) return withDone(g, function (done) { return fn.call(self, done); });
    if (flavor === 'jest') return fn.call(self);
    if (flavor === 'vitest' && isHook && fn.length === 0) return fn.call(self);
    return fn.call(self, context);
  }
  function withDone(g, call) {
    g.waitsForDone = true;
    var done = function (error) {
      if (error === undefined || error === null) g.resolve();
      else g.reject(error instanceof Error ? error : new Error('done() was called with something that is not an Error: ' + sandbox.inspect(error)));
    };
    var returned = call(done);
    if (thenable(returned)) g.reject(new Error('a test that takes a done callback also returned a promise'));
    return undefined;
  }

  function timeoutFor(node, flavor) {
    for (var at = node; at !== null; at = at.parent) if (at.timeout !== undefined) return at.timeout === 0 ? Infinity : at.timeout;
    return DEFAULT_TIMEOUT[flavor];
  }

  // mocha's this: one object for a suite, its hooks and its tests, whose values a
  // nested suite inherits, with the timeout and skip of what runs and the test a
  // hook runs for.
  function suiteContext(suite) {
    if (suite.mochaContext === undefined) suite.mochaContext = Object.create(suite.parent === null ? Object.prototype : suiteContext(suite.parent));
    return suite.mochaContext;
  }
  function mochaThis(node, g, test) {
    var self = suiteContext(node.kind === 'test' ? node.parent : node);
    var own = {
      timeout: function (ms) {
        if (ms === undefined) return g === null ? node.timeout : g.ms;
        node.timeout = Number(ms);
        if (g !== null) g.setTimeout(Number(ms) === 0 ? Infinity : Number(ms));
        return self;
      },
      slow: function () { return self; },
      retries: function (n) { node.retries = n; return self; },
      skip: function () { throw new SkipSignal(); },
      test: test === undefined ? undefined : { title: test.name, fullTitle: function () { return fullName(test).split(' > ').join(' '); }, parent: { title: test.parent.name } },
      currentTest: test === undefined ? undefined : { title: test.name, fullTitle: function () { return fullName(test).split(' > ').join(' '); } },
    };
    Object.keys(own).forEach(function (key) { Object.defineProperty(self, key, { configurable: true, writable: true, enumerable: false, value: own[key] }); });
    return self;
  }

  // --- building the suites whose bodies are async ----------------------------------------

  async function build(suite) {
    if (suite.build !== null || suite.pending !== null) {
      var outer = current;
      current = suite;
      try {
        if (suite.build !== null) {
          var body = suite.build;
          suite.build = null;
          await guard(function () { return body.call(suite.buildThis); }, Infinity);
        }
        if (suite.pending !== null) {
          var pending = suite.pending;
          suite.pending = null;
          await guard(function () { return pending; }, Infinity);
        }
      } catch (error) {
        suite.failed = error;
      } finally {
        current = outer;
      }
    }
    for (var i = 0; i < suite.children.length; i++) if (suite.children[i].kind === 'suite') await build(suite.children[i]);
  }

  // --- running --------------------------------------------------------------------------

  function anyOnly(node) {
    if (node.flavor !== 'node' && node.only) return true;
    if (node.kind === 'suite') for (var i = 0; i < node.children.length; i++) if (anyOnly(node.children[i])) return true;
    return false;
  }
  function selected(node, onlyMode) {
    if (!onlyMode) return true;
    for (var at = node; at !== null; at = at.parent) if (at.only && at.flavor !== 'node') return true;
    return node.kind === 'suite' && anyOnly(node);
  }
  function runnable(node, onlyMode) {
    if (node.kind === 'test') return !node.skip && !inSkipped(node) && selected(node, onlyMode);
    if (node.skip || node.failed !== null) return false;
    for (var i = 0; i < node.children.length; i++) if (runnable(node.children[i], onlyMode)) return true;
    return false;
  }
  function eachTest(node, visit) {
    if (node.kind === 'test') visit(node);
    else node.children.forEach(function (child) { eachTest(child, visit); });
  }
  function ancestors(node) {
    var out = [];
    for (var at = node.parent; at !== null; at = at.parent) out.unshift(at);
    return out;
  }

  async function runHook(hook, node, test, context) {
    var timeout = hook.timeout !== undefined ? hook.timeout : timeoutFor(node, hook.flavor);
    return guard(function (g) {
      var self = hook.flavor === 'jest' ? mochaThis(node, g, test) : undefined;
      return invoke(hook.fn, hook.flavor, context, self, g, true);
    }, timeout);
  }

  async function runSuite(suite, report, onlyMode) {
    if (suite.failed !== null) {
      report.push({ name: fullName(suite), outcome: 'Failed', message: 'the suite\'s body failed: ' + describe(suite.failed) });
      return;
    }
    if (!runnable(suite, onlyMode)) {
      eachTest(suite, function (test) { report.push({ name: fullName(test), outcome: 'Skipped', message: '' }); });
      return;
    }
    var teardowns = [];
    var failedBefore = null;
    for (var b = 0; b < suite.hooks.before.length && failedBefore === null; b++) {
      try {
        var returned = await runHook(suite.hooks.before[b], suite, undefined, { name: suite.name });
        if (typeof returned === 'function' && suite.hooks.before[b].flavor === 'vitest') teardowns.unshift(returned);
      } catch (error) {
        failedBefore = error;
      }
    }
    if (failedBefore !== null) {
      eachTest(suite, function (test) {
        report.push(runnable(test, onlyMode) ? { name: fullName(test), outcome: 'Failed', message: '"before all" hook failed: ' + describe(failedBefore) } : { name: fullName(test), outcome: 'Skipped', message: '' });
      });
    } else {
      for (var i = 0; i < suite.children.length; i++) {
        var child = suite.children[i];
        if (child.kind === 'suite') await runSuite(child, report, onlyMode);
        else await runTest(child, report, onlyMode);
      }
    }
    var after = suite.hooks.after.slice();
    for (var a = 0; a < teardowns.length + after.length; a++) {
      try {
        if (a < teardowns.length) await guard(teardowns[a], timeoutFor(suite, 'vitest'));
        else await runHook(after[a - teardowns.length], suite, undefined, { name: suite.name });
      } catch (error) {
        report.push({ name: (suite.parent === null ? '' : fullName(suite) + ' > ') + '"after all" hook', outcome: 'Failed', message: describe(error) });
      }
    }
  }

  function newRun(test, name) {
    return { test: test, name: name, skipped: false, finishers: [], failers: [], subtests: [], subFailed: 0, subHooks: { before: [], after: [], beforeEach: [], afterEach: [] }, plan: undefined, assertions: 0, expected: undefined, hasAssertions: false, expectCalls: 0, mocks: [] };
  }

  async function runTest(test, report, onlyMode) {
    var name = fullName(test);
    if (!runnable(test, onlyMode)) { report.push({ name: name, outcome: 'Skipped', message: '' }); return; }
    var attempts = 1 + (test.retries || fileRetries);
    var outcome;
    for (var attempt = 0; attempt < attempts; attempt++) {
      outcome = await attemptTest(test, name, report);
      if (outcome.outcome !== 'Failed') break;
    }
    report.push(outcome);
  }

  async function attemptTest(test, name, report) {
    var run = newRun(test, name);
    var outer = running;
    running = run;
    var failure = null;
    run.subtestOf = function (subName, options, fn) { return subtest(run, report, subName, options, fn); };
    var context = contextFor(test, run, report);
    try {
      var chain = ancestors(test);
      var cleanups = [];
      try {
        for (var s = 0; s < chain.length; s++) {
          for (var h = 0; h < chain[s].hooks.beforeEach.length; h++) {
            var hook = chain[s].hooks.beforeEach[h];
            var returned = await runHook(hook, test, test, context);
            if (typeof returned === 'function' && hook.flavor === 'vitest') cleanups.unshift(returned);
          }
        }
      } catch (error) {
        failure = error instanceof SkipSignal ? error : { hook: '"before each" hook failed: ', error: error };
      }
      if (failure === null) {
        try {
          await guard(function (g) {
            var self = test.flavor === 'jest' ? mochaThis(test, g, test) : undefined;
            return typeof test.run === 'function' ? test.run(context, g) : invoke(test.fn, test.flavor, context, self, g, false);
          }, timeoutFor(test, test.flavor));
          // A node:test test ends when its subtests have, as in Node.
          while (run.subtests.length > 0) await run.subtests.shift();
        } catch (error) {
          failure = error;
        }
      }
      for (var c = 0; c < cleanups.length; c++) {
        try { await guard(cleanups[c], timeoutFor(test, 'vitest')); } catch (error) { if (failure === null) failure = error; }
      }
      for (var r = chain.length - 1; r >= 0; r--) {
        for (var e = 0; e < chain[r].hooks.afterEach.length; e++) {
          try { await runHook(chain[r].hooks.afterEach[e], test, test, context); } catch (error) { if (failure === null) failure = { hook: '"after each" hook failed: ', error: error }; }
        }
      }
      if (failure === null) failure = checkCounts(run);
      if (failure !== null && !(failure instanceof SkipSignal)) {
        for (var f = 0; f < run.failers.length; f++) { try { await guard(run.failers[f], Infinity); } catch (error) { /* the test has failed already */ } }
      }
      for (var n = 0; n < run.finishers.length; n++) {
        try { await guard(run.finishers[n], Infinity); } catch (error) { if (failure === null) failure = error; }
      }
    } finally {
      run.mocks.forEach(function (tracker) { tracker.restoreAll(); });
      running = outer;
    }
    if (failure instanceof SkipSignal || (failure === null && run.skipped)) return { name: name, outcome: 'Skipped', message: failure instanceof SkipSignal ? failure.reason : '' };
    if (test.fails) return failure === null ? { name: name, outcome: 'Failed', message: 'the test is marked as failing, and it passed' } : { name: name, outcome: 'Passed', message: '' };
    if (failure === null && run.subFailed > 0) return { name: name, outcome: 'Failed', message: run.subFailed + ' subtest' + (run.subFailed > 1 ? 's' : '') + ' failed' };
    if (failure === null) return { name: name, outcome: 'Passed', message: '' };
    if (failure.hook !== undefined) return { name: name, outcome: 'Failed', message: failure.hook + describe(failure.error) };
    return { name: name, outcome: 'Failed', message: describe(failure) };
  }

  function checkCounts(run) {
    if (run.plan !== undefined && run.plan !== run.assertions) return new Error('plan expected ' + run.plan + ' assertions but received ' + run.assertions);
    if (run.expected !== undefined && run.expected !== run.expectCalls) return new Error('expected ' + run.expected + ' assertion' + (run.expected === 1 ? '' : 's') + ' to be called but received ' + run.expectCalls + ' assertion call' + (run.expectCalls === 1 ? '' : 's') + '.');
    if (run.hasAssertions && run.expectCalls === 0) return new Error('expected at least one assertion to be called but received none.');
    return null;
  }

  // What a test is given: node:test's t, vitest's context, or for mocha and jest nothing but this.
  function contextFor(test, run, report) {
    if (test.flavor === 'vitest') {
      return {
        task: { name: test.name, fullName: run.name, mode: 'run', meta: {} },
        expect: sandbox.expect,
        skip: function (condition, note) {
          if (typeof condition === 'string' || condition === undefined) throw new SkipSignal(condition);
          if (condition) throw new SkipSignal(note);
        },
        onTestFinished: function (fn) { run.finishers.push(fn); },
        onTestFailed: function (fn) { run.failers.push(fn); },
        signal: sandbox.newSignal(),
      };
    }
    if (test.flavor !== 'node') return undefined;
    var t = {
      name: test.name,
      fullName: run.name,
      signal: sandbox.newSignal(),
      skip: function () { run.skipped = true; },
      todo: function () { run.skipped = true; },
      diagnostic: function () {},
      plan: function (count) { run.plan = count; },
      runOnly: sandbox.unavailable('t.runOnly', 'the sandbox runs every test of a file unless it is skipped'),
      before: function (fn, options) { addHook('node', 'before', fn, options); },
      after: function (fn) { run.finishers.unshift(fn); },
      beforeEach: function (fn, options) { run.subHooks.beforeEach.push({ fn: fn, flavor: 'node', timeout: options && options.timeout }); },
      afterEach: function (fn, options) { run.subHooks.afterEach.push({ fn: fn, flavor: 'node', timeout: options && options.timeout }); },
      test: function (name, options, fn) { return subtest(run, report, name, options, fn); },
    };
    Object.defineProperty(t, 'mock', { get: function () { if (run.ownMock === undefined) { run.ownMock = sandbox.newMockTracker(); run.mocks.push(run.ownMock); } return run.ownMock; } });
    Object.defineProperty(t, 'assert', { get: function () { return countedAssert(run); } });
    return t;
  }

  function countedAssert(run) {
    var strict = sandbox.assertStrict;
    var counted = {};
    Object.keys(strict).forEach(function (key) {
      if (typeof strict[key] !== 'function' || key === 'AssertionError') return;
      counted[key] = function () { run.assertions++; return strict[key].apply(strict, arguments); };
    });
    counted.snapshot = sandbox.unavailable('t.assert.snapshot', 'the sandbox keeps no snapshot files');
    counted.fileSnapshot = counted.snapshot;
    return counted;
  }

  function subtest(parent, report, name, options, fn) {
    if (typeof name === 'function') { fn = name; options = {}; name = fn.name || '<anonymous>'; }
    if (typeof options === 'function') { fn = options; options = {}; }
    if (options === undefined || options === null) options = {};
    var test = { kind: 'test', name: String(name), parent: { kind: 'suite', name: parent.name, parent: null, hooks: { before: [], after: [], beforeEach: parent.subHooks.beforeEach, afterEach: parent.subHooks.afterEach }, skip: false, timeout: undefined }, flavor: 'node', fn: fn,
      skip: options.skip === true || typeof options.skip === 'string' || options.todo === true || typeof options.todo === 'string' || typeof fn !== 'function', only: false, timeout: options.timeout, fails: false, retries: 0 };
    var fullTitle = parent.name + ' > ' + test.name;
    var done = (async function () {
      var outcome;
      if (test.skip) outcome = { name: fullTitle, outcome: 'Skipped', message: '' };
      else {
        outcome = await attemptTest(test, fullTitle, report);
      }
      if (outcome.outcome === 'Failed') parent.subFailed++;
      report.push(outcome);
    })();
    parent.subtests.push(done);
    return done;
  }

  // Runs the file's tree; the report gets one entry per test, in order.
  async function runAll(report) {
    phase = 'build';
    await build(root);
    phase = 'run';
    var onlyMode = anyOnly(root);
    await runSuite(root, report, onlyMode);
    stray.forEach(function (error) { report.push({ name: 'an error no test caught', outcome: 'Failed', message: describe(error) }); });
    stray = [];
  }

  return {
    SkipSignal: SkipSignal,
    reset: reset,
    addTest: addTest,
    addSuite: addSuite,
    addHook: addHook,
    guard: guard,
    abandon: abandon,
    runAll: runAll,
    describe: describe,
    mochaThis: mochaThis,
    current: function () { return running; },
    // jest.setTimeout and jest.retryTimes: for the rest of the file.
    setFileTimeout: function (ms) { root.timeout = ms; },
    setFileRetries: function (count) { fileRetries = count; },
    phase: function () { return phase; },
    NEVER: NEVER,
  };
}`;

/** node:test: test, describe and it, their hooks, subtests and a mock tracker. */
export const NODE_TEST: string = String.raw`function (require, sandbox) {
  var tests = sandbox.tests;
  function args(name, options, fn) {
    if (typeof name === 'function') return { name: name.name || '<anonymous>', options: {}, fn: name };
    if (typeof name === 'object' && name !== null) return { name: '<anonymous>', options: name, fn: options };
    if (typeof options === 'function') return { name: name, options: {}, fn: options };
    return { name: name, options: options === undefined || options === null ? {} : options, fn: fn };
  }
  function adder(extra) {
    return function (name, options, fn) {
      var a = args(name, options, fn);
      var opts = Object.assign({}, a.options, extra);
      var running = tests.current();
      // Inside a running test, test() makes a subtest of it, as t.test() does.
      if (running !== null && tests.phase() === 'run') return running.test.flavor === 'node' ? running.subtestOf(a.name, opts, a.fn) : Promise.reject(new Error('node:test test() was called inside a running test of another runner'));
      tests.addTest('node', a.name, a.fn, opts);
      return Promise.resolve();
    };
  }
  function suiter(extra) {
    return function (name, options, fn) {
      var a = args(name, options, fn);
      tests.addSuite('node', a.name, a.fn, Object.assign({}, a.options, extra));
      return Promise.resolve();
    };
  }
  var test = adder({});
  test.skip = adder({ skip: true });
  test.todo = adder({ todo: true });
  test.only = adder({});
  var describe = suiter({});
  describe.skip = suiter({ skip: true });
  describe.todo = suiter({ todo: true });
  describe.only = suiter({});
  var it = adder({});
  it.skip = test.skip;
  it.todo = test.todo;
  it.only = test.only;
  function hook(kind) { return function (fn, options) { tests.addHook('node', kind, fn, options); }; }
  test.test = test;
  test.it = it;
  test.describe = describe;
  test.suite = describe;
  test.before = hook('before');
  test.after = hook('after');
  test.beforeEach = hook('beforeEach');
  test.afterEach = hook('afterEach');
  test.mock = sandbox.newMockTracker();
  test.run = sandbox.unavailable('node:test run()', 'the sandbox runs test files with run_tests');
  test.snapshot = { setDefaultSnapshotSerializers: sandbox.unavailable('snapshot.setDefaultSnapshotSerializers', 'the sandbox keeps no snapshot files'), setResolveSnapshotPath: sandbox.unavailable('snapshot.setResolveSnapshotPath', 'the sandbox keeps no snapshot files') };
  test.MockTracker = function () { return sandbox.newMockTracker(); };
  test['default'] = test;
  return test;
}`;
