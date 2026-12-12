// tape and tap for the test runner (18.3 step 5), as the modules `tape` and
// `tap`. A test gets `t` with its assertions; a failing assertion does not stop
// the test, which fails at its end with every failure it had. A test ends with
// `t.end()`, when its plan is met, or when the promise its function returns
// settles. Subtests run after their test, in order (tape) or when they are
// added (tap), and their failures are their test's.
//
// tap's snapshots and its fixtures are not here; tap's `t.match` follows
// tap's rules for strings, patterns, classes and objects.

/** An expression: `function (sandbox)` that defines the interfaces `tape` and `tap`. */
export const TAPE: string = String.raw`function (sandbox) {
  var tests = sandbox.tests;
  var util = sandbox.builtin('util');
  sandbox.builtin('assert');
  function show(value) { return util.inspect(value, { depth: 3, breakLength: Infinity }); }
  function thenable(value) { return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function'; }

  // tap's match: a string or pattern against a string, a class against its instances, an object's properties one by one.
  function match(actual, pattern, seen) {
    seen = seen || [];
    if (pattern === actual) return true;
    if (pattern === null || pattern === undefined) return actual == pattern;
    if (pattern instanceof RegExp) return actual instanceof RegExp ? String(actual) === String(pattern) : pattern.test(String(actual));
    if (typeof pattern === 'string') return typeof actual === 'string' ? actual.indexOf(pattern) >= 0 || actual === pattern : actual == pattern;
    if (typeof pattern === 'function') {
      if (pattern === String) return typeof actual === 'string';
      if (pattern === Number) return typeof actual === 'number';
      if (pattern === Boolean) return typeof actual === 'boolean';
      if (pattern === Symbol) return typeof actual === 'symbol';
      if (pattern === BigInt) return typeof actual === 'bigint';
      if (pattern === Function) return typeof actual === 'function';
      return actual instanceof pattern || (typeof actual === 'function' && actual === pattern);
    }
    if (typeof pattern !== 'object') return actual == pattern;
    if (actual === null || actual === undefined || (typeof actual !== 'object' && typeof actual !== 'function')) return false;
    if (pattern instanceof Date) return actual instanceof Date && actual.getTime() === pattern.getTime();
    if (seen.indexOf(pattern) >= 0) return true;
    var inner = seen.concat([pattern]);
    if (Array.isArray(pattern)) {
      if (!Array.isArray(actual) && typeof actual.length !== 'number') return false;
      return pattern.every(function (item, i) { return match(actual[i], item, inner); });
    }
    return Object.keys(pattern).every(function (key) { return match(actual[key], pattern[key], inner); });
  }
  // tap's has: every property in the pattern is there and deep-equal, loosely.
  function has(actual, pattern) {
    if (pattern === null || typeof pattern !== 'object') return sandbox.isDeepEqual(actual, pattern, false);
    if (actual === null || typeof actual !== 'object') return false;
    return Object.keys(pattern).every(function (key) { return has(actual[key], pattern[key]); });
  }
  function throwsMatch(error, expected) {
    if (expected === undefined) return true;
    if (expected instanceof RegExp) return expected.test(error && error.message !== undefined ? String(error.message) : String(error));
    if (typeof expected === 'function') {
      if (expected.prototype !== undefined && error instanceof expected) return true;
      if (Error.isPrototypeOf(expected) || expected === Error) return false;
      return expected.call({}, error) === true;
    }
    if (expected !== null && typeof expected === 'object') return match(error, expected);
    return true;
  }

  // One test's run: its t, its failures and how it ends. style is 'tape' or 'tap'.
  function runOne(style, name, options, fn, onEnd, guardOf) {
    var state = { failures: [], count: 0, plan: undefined, ended: false, subtests: [], teardowns: [], running: null, waitingSubtests: [] };
    var t = makeT(style, name, state, function () { return guardOf(); });
    function finish() {
      if (state.ended) return;
      state.ended = true;
      (async function () {
        if (style === 'tape') {
          for (var i = 0; i < state.subtests.length; i++) await runSub(state.subtests[i]);
        } else {
          while (state.waitingSubtests.length > 0) await state.waitingSubtests.shift();
        }
        for (var d = 0; d < state.teardowns.length; d++) {
          try { await state.teardowns[d](); } catch (error) { state.failures.push('teardown failed: ' + tests.describe(error)); }
        }
        if (state.plan !== undefined && state.count !== state.plan) state.failures.push('plan != count: expected ' + state.plan + ' assertions, got ' + state.count);
        onEnd(state.failures);
      })();
    }
    function runSub(sub) {
      return new Promise(function (resolve) {
        runOne(style, sub.name, sub.options, sub.fn, function (failures) {
          failures.forEach(function (failure) { state.failures.push(sub.name + ': ' + failure); });
          resolve();
        }, guardOf);
      });
    }
    state.finish = finish;
    state.runSub = runSub;
    if (options.skip || typeof fn !== 'function') { finish(); return; }
    try {
      var returned = fn.call(t, t);
      if (thenable(returned)) {
        returned.then(function () { if (!state.ended && (style === 'tap' || state.plan === undefined)) finish(); }, function (error) { state.failures.push(tests.describe(error)); finish(); });
      } else if (style === 'tap' && state.plan === undefined && !state.ended && state.subtests.length + state.waitingSubtests.length > 0 && state.count === 0) {
        // A tap test that only adds subtests ends when they have.
        finish();
      }
    } catch (error) {
      state.failures.push(tests.describe(error));
      finish();
    }
  }

  function makeT(style, name, state, guardOf) {
    var t = { name: name };
    function record(pass, message, fallback, extra) {
      if (state.ended && style === 'tape') { state.failures.push('an assertion ran after the test ended: ' + (message || fallback)); return pass; }
      state.count += 1;
      if (!pass) state.failures.push((message === undefined || message === '' ? fallback : String(message)) + (extra === undefined ? '' : '\n  ' + extra));
      if (state.plan !== undefined && state.count === state.plan) Promise.resolve().then(state.finish);
      return pass;
    }
    function compared(actual, expected) { return 'expected: ' + show(expected) + '\n  actual:   ' + show(actual); }
    function alias(names, fn) { names.forEach(function (n) { t[n] = fn; }); }

    alias(['ok', 'true', 'assert'], function (value, message) { return record(!!value, message, 'should be truthy', 'actual: ' + show(value)); });
    alias(['notOk', 'false', 'notok'], function (value, message) { return record(!value, message, 'should be falsy', 'actual: ' + show(value)); });
    alias(['equal', 'equals', 'isEqual', 'is', 'strictEqual', 'strictEquals'], function (a, b, message) { return record(Object.is(a, b) || a === b, message, 'should be strictly equal', compared(a, b)); });
    alias(['notEqual', 'notEquals', 'isNotEqual', 'isNot', 'not', 'doesNotEqual', 'notStrictEqual', 'notStrictEquals', 'isInequal'], function (a, b, message) { return record(!(Object.is(a, b) || a === b), message, 'should not be strictly equal', 'both: ' + show(a)); });
    alias(['looseEqual', 'looseEquals'], function (a, b, message) { return record(a == b, message, 'should be loosely equal', compared(a, b)); });
    alias(['notLooseEqual', 'notLooseEquals'], function (a, b, message) { return record(a != b, message, 'should not be loosely equal', 'both: ' + show(a)); });
    alias(['deepEqual', 'deepEquals', 'isEquivalent', 'strictSame', 'strictSimilar'], function (a, b, message) { return record(sandbox.isDeepEqual(a, b, true), message, 'should be deeply equal', compared(a, b)); });
    alias(['notDeepEqual', 'notDeepEquals', 'notEquivalent', 'notDeeply', 'isNotDeepEqual', 'isNotEquivalent', 'strictNotSame'], function (a, b, message) { return record(!sandbox.isDeepEqual(a, b, true), message, 'should not be deeply equal', 'both: ' + show(a)); });
    alias(['deepLooseEqual', 'same', 'looseEquivalent'], function (a, b, message) { return record(sandbox.isDeepEqual(a, b, false), message, 'should be loosely deeply equal', compared(a, b)); });
    alias(['notDeepLooseEqual', 'notSame', 'notLooseEquivalent'], function (a, b, message) { return record(!sandbox.isDeepEqual(a, b, false), message, 'should not be loosely deeply equal', 'both: ' + show(a)); });
    alias(['error', 'ifError', 'ifErr', 'iferror'], function (error, message) { return record(!error, message === undefined ? String(error) : message, 'should not be an error', 'actual: ' + show(error)); });
    t.pass = function (message) { return record(true, message, 'pass'); };
    t.fail = function (message) { return record(false, message, 'fail'); };
    t.skip = function () { return true; };
    t.todo = function () { return true; };
    t.comment = function (message) { sandbox.writeOut('# ' + String(message) + '\n'); };
    t.match = function (actual, pattern, message) {
      return style === 'tape' && !(pattern instanceof RegExp) ? record(false, message, 'tape\'s t.match takes a RegExp')
        : record(match(actual, pattern), message, 'should match pattern provided', 'pattern: ' + show(pattern) + '\n  actual:  ' + show(actual));
    };
    t.notMatch = function (actual, pattern, message) { return record(!match(actual, pattern), message, 'should not match pattern provided', 'pattern: ' + show(pattern) + '\n  actual:  ' + show(actual)); };
    t.doesNotMatch = t.notMatch;
    t.has = function (actual, pattern, message) { return record(has(actual, pattern), message, 'should contain all provided fields', compared(actual, pattern)); };
    t.hasStrict = t.has;
    t.notHas = function (actual, pattern, message) { return record(!has(actual, pattern), message, 'should not contain all provided fields', compared(actual, pattern)); };
    t.type = function (value, type, message) {
      var pass = typeof type === 'string' ? (typeof value === type || (value !== null && value !== undefined && value.constructor && value.constructor.name === type)) : value instanceof type;
      return record(pass, message, 'type is ' + (typeof type === 'string' ? type : type.name), 'actual: ' + show(value));
    };
    t.throws = function (fn, expected, message) {
      if (typeof expected === 'string' && message === undefined) { message = expected; expected = undefined; }
      var caught;
      var threw = false;
      try { fn(); } catch (error) { threw = true; caught = error; }
      if (!threw) return record(false, message, 'should throw');
      return record(throwsMatch(caught, expected), message, 'should throw the expected error', 'expected: ' + show(expected) + '\n  actual:   ' + show(caught)) ? caught : caught;
    };
    t.doesNotThrow = function (fn, expected, message) {
      if (typeof expected === 'string' && message === undefined) message = expected;
      try { fn(); } catch (error) { return record(false, message, 'should not throw', 'threw: ' + show(error)); }
      return record(true, message, 'should not throw');
    };
    t.notThrow = t.doesNotThrow;
    t.rejects = function (promiseOrFn, expected, message) {
      if (typeof expected === 'string' && message === undefined) { message = expected; expected = undefined; }
      var pending = Promise.resolve().then(function () { return typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn; }).then(
        function () { record(false, message, 'should reject'); },
        function (error) { record(throwsMatch(error, expected), message, 'should reject with the expected error', 'actual: ' + show(error)); });
      state.waitingSubtests.push(pending);
      return pending;
    };
    t.resolves = function (promiseOrFn, message) {
      var pending = Promise.resolve().then(function () { return typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn; }).then(
        function () { record(true, message, 'should resolve'); },
        function (error) { record(false, message, 'should resolve', 'rejected: ' + show(error)); });
      state.waitingSubtests.push(pending);
      return pending;
    };
    t.plan = function (count) { state.plan = count; if (count === 0) Promise.resolve().then(state.finish); };
    t.end = function (error) {
      if (error) record(false, undefined, 'should not be an error', 'actual: ' + show(error));
      if (state.ended && style === 'tape') { state.failures.push('.end() was called more than once'); return; }
      state.finish();
    };
    t.teardown = function (fn) { state.teardowns.push(fn); };
    t.timeoutAfter = function (ms) { var g = guardOf(); if (g !== null) g.setTimeout(ms); };
    t.setTimeout = t.timeoutAfter;
    // A subtest is one assertion of its parent, toward its plan: in tape when it is
    // added, since it runs after its parent ends; in tap when it ends.
    t.test = function (subName, options, fn) {
      var sub = normalise(subName, options, fn);
      if (style === 'tape') { state.subtests.push(sub); state.count += 1; return undefined; }
      var promise = state.runSub(sub).then(function () {
        state.count += 1;
        if (state.plan !== undefined && state.count === state.plan && !state.ended) state.finish();
      });
      state.waitingSubtests.push(promise);
      return promise;
    };
    t.beforeEach = sandbox.unavailable('t.beforeEach()', 'not yet in the sandbox\'s tap; set things up in the test');
    t.afterEach = sandbox.unavailable('t.afterEach()', 'not yet in the sandbox\'s tap; clean up in the test');
    t.before = t.beforeEach;
    t.matchSnapshot = sandbox.unavailable('t.matchSnapshot()', 'the sandbox keeps no snapshot files');
    t.resolveMatchSnapshot = t.matchSnapshot;
    t.cleanSnapshot = function (text) { return text; };
    t.formatSnapshot = function (value) { return value; };
    t.testdir = sandbox.unavailable('t.testdir()', 'tap\'s fixtures are not yet in the sandbox');
    t.mock = sandbox.unavailable('t.mock()', 'the sandbox does not replace modules');
    t.mockRequire = t.mock;
    t.mockImport = t.mock;
    t.intercept = sandbox.unavailable('t.intercept()', 'not yet in the sandbox; spy on the method by hand');
    t.capture = t.intercept;
    return t;
  }

  function normalise(name, options, fn) {
    if (typeof name === 'function') return { name: name.name || '(unnamed test)', options: {}, fn: name };
    if (name !== null && typeof name === 'object') return { name: '(unnamed test)', options: name, fn: options };
    if (typeof options === 'function') return { name: String(name), options: {}, fn: options };
    return { name: name === undefined ? '(unnamed test)' : String(name), options: options || {}, fn: fn };
  }

  function register(style, extra) {
    return function (name, options, fn) {
      var x = normalise(name, options, fn);
      var opts = Object.assign({}, x.options, extra);
      tests.addTest('tape', x.name, x.fn, {
        skip: opts.skip === true || typeof opts.skip === 'string' || opts.todo === true,
        only: opts.only === true,
        timeout: opts.timeout,
        run: function (context, g) {
          g.waitsForDone = true;
          runOne(style, x.name, {}, x.fn, function (failures) {
            if (failures.length === 0) g.resolve();
            else g.reject(new Error(failures.length + ' assertion' + (failures.length === 1 ? '' : 's') + ' failed: ' + failures.join('\n')));
          }, function () { return g; });
          return undefined;
        },
      });
    };
  }

  sandbox.defineInterface('tape', function () {
    var tape = register('tape', {});
    tape.test = tape;
    tape.skip = register('tape', { skip: true });
    tape.only = register('tape', { only: true });
    tape.onFinish = function (fn) { tests.addHook('tape', 'after', function () { fn(); }, {}); };
    tape.onFailure = sandbox.unavailable('tape.onFailure()', 'not yet in the sandbox');
    tape.createStream = sandbox.unavailable('tape.createStream()', 'the sandbox reports tape\'s tests itself');
    tape.createHarness = sandbox.unavailable('tape.createHarness()', 'the sandbox reports tape\'s tests itself');
    tape.wait = function () {};
    tape.run = function () {};
    return tape;
  });

  // tap: the module is the root test. Its own assertions, made as the file loads, are one test of the file.
  sandbox.defineInterface('tap', function () {
    var test = register('tap', {});
    var rootState = null;
    var root = {};
    function rootT() {
      if (rootState !== null && rootState.file === sandbox.file) return rootState.t;
      var failures = [];
      var counted = { failures: failures, count: 0, plan: undefined, ended: false, subtests: [], teardowns: [], waitingSubtests: [], finish: function () {}, runSub: null };
      var t = makeT('tap', 'tap', counted, function () { return null; });
      rootState = { file: sandbox.file, t: t, counted: counted };
      tests.addTest('tape', 'top-level assertions', function () {}, { run: function () {
        if (counted.plan !== undefined && counted.count !== counted.plan) failures.push('plan != count: expected ' + counted.plan + ' assertions, got ' + counted.count);
        return failures.length === 0 ? undefined : Promise.reject(new Error(failures.length + ' assertion' + (failures.length === 1 ? '' : 's') + ' failed: ' + failures.join('\n')));
      } });
      return t;
    }
    var proto = makeT('tap', 'tap', { failures: [], count: 0, subtests: [], teardowns: [], waitingSubtests: [] }, function () { return null; });
    Object.keys(proto).forEach(function (key) {
      if (typeof proto[key] !== 'function') return;
      root[key] = function () { var t = rootT(); return t[key].apply(t, arguments); };
    });
    // A test added at the top level is an assertion toward the top level's plan, once there is one.
    root.test = function () {
      if (rootState !== null && rootState.file === sandbox.file) rootState.counted.count += 1;
      return test.apply(this, arguments);
    };
    root.only = register('tap', { only: true });
    root.skip = register('tap', { skip: true });
    root.todo = register('tap', { todo: true });
    root.end = function () {};
    root.plan = function (count) { var t = rootT(); t.plan(count); };
    root.teardown = function (fn) { tests.addHook('tape', 'after', function () { return fn(); }, {}); };
    root.mochaGlobals = sandbox.unavailable('tap.mochaGlobals()', 'the sandbox defines mocha\'s globals already');
    root.t = root;
    root.tap = root;
    root['default'] = root;
    return root;
  });
}`;
