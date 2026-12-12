// The other test runners' interfaces for the test runner (18.3 step 5):
// mocha's, jest's and vitest's `describe`, `it`, `test` and hooks, as globals
// and as the modules `vitest`, `@jest/globals` and `expect`, with `.skip`,
// `.only`, `.todo` and `.each`; `jest` and `vi` with their mock functions.
//
// The globals behave as mocha's and jest's do: a test that takes an argument
// gets a done callback, and `this` has `timeout()` and `skip()`. In a package
// that depends on vitest and not on jest or mocha, they behave as vitest's:
// a test gets vitest's context instead. Imported from `vitest`, they always
// do.

/** An expression: `function (sandbox, mocks)` that sets `sandbox.interfaceNames`, `sandbox.interfaceModule` and `sandbox.installGlobals`. */
export const INTERFACES: string = String.raw`function (sandbox, mocks) {
  var tests = sandbox.tests;
  var util = sandbox.builtin('util');
  function show(value) { return util.inspect(value, { depth: 1, breakLength: Infinity }); }

  // --- .each: the rows of a table, and a test's name for each -----------------------------

  function rowsOf(table, values) {
    if (Array.isArray(table) && Array.isArray(table.raw)) {
      // A tagged template: a header row "a | b", then the values, row by row.
      var names = table[0].split('|').map(function (name) { return name.trim(); }).filter(function (name) { return name !== ''; });
      if (names.length === 0) throw new Error('.each: the table\'s first row must name its columns, as "a | b | expected"');
      if (values.length % names.length !== 0) throw new Error('.each: the table has ' + values.length + ' values, which is not a whole number of rows of ' + names.length);
      var rows = [];
      for (var i = 0; i < values.length; i += names.length) {
        var row = {};
        names.forEach(function (name, j) { row[name] = values[i + j]; });
        rows.push({ args: [row], object: row });
      }
      return rows;
    }
    if (!Array.isArray(table)) throw new TypeError('.each must be called with an array or a tagged template. Received ' + sandbox.describeType(table));
    return table.map(function (row) {
      if (Array.isArray(row)) return { args: row, object: null };
      if (row !== null && typeof row === 'object') return { args: [row], object: row };
      return { args: [row], object: null };
    });
  }
  function titleOf(template, row, index) {
    var name = typeof template === 'function' ? template.name : String(template);
    if (row.object !== null) {
      name = name.replace(/\$([\w$]+(?:\.[\w$]+)*)/g, function (whole, path) {
        var value = row.object;
        var parts = path.split('.');
        for (var p = 0; p < parts.length; p++) {
          if (value === null || value === undefined) return whole;
          value = value[parts[p]];
        }
        return typeof value === 'string' ? value : show(value);
      });
    }
    var args = row.args.slice();
    return name.replace(/%[sdifjoOp#$%]/g, function (directive) {
      if (directive === '%%') return '%';
      if (directive === '%#') return String(index);
      if (directive === '%$') return String(index + 1);
      if (args.length === 0) return directive;
      var value = args.shift();
      if (directive === '%p') return show(value);
      return util.format(directive, value);
    });
  }

  // --- the functions of one runner's interface --------------------------------------------

  function makeInterface(flavor) {
    // (name, fn, timeout), (name, fn, options), or vitest's (name, options, fn).
    function argsOf(a, b, c) {
      var name = typeof a === 'function' ? a.name : a;
      var fn;
      var options = {};
      if (typeof a === 'function' && b === undefined) { fn = a; }
      else if (b !== null && typeof b === 'object') { options = b; fn = c; }
      else {
        fn = b;
        if (typeof c === 'number') options = { timeout: c };
        else if (c !== null && typeof c === 'object') options = c;
      }
      return { name: name === undefined ? '' : String(name), fn: fn, options: options };
    }
    function merge(a, b) { return Object.assign({}, a, b); }
    var selfOf = flavor === 'jest' ? function (suite) { return tests.mochaThis(suite, null); } : undefined;

    function lazy(target, name, make) {
      Object.defineProperty(target, name, { configurable: true, enumerable: true, get: function () { return make(); } });
    }

    function makeTest(flags) {
      var add = function (a, b, c) {
        var x = argsOf(a, b, c);
        tests.addTest(flavor, x.name, x.fn, merge(x.options, flags));
      };
      modifiers(add, flags, makeTest, function (fn, row) { return function () { return fn.apply(this, row.args); }; });
      add['for'] = function (table) {
        var values = Array.prototype.slice.call(arguments, 1);
        return function (template, fn, options) {
          rowsOf(table, values).forEach(function (row, index) {
            var value = row.object !== null ? row.object : row.args.length === 1 && !Array.isArray(table[index]) ? row.args[0] : row.args;
            add(titleOf(template, row, index), function (context) { return fn.call(this, value, context); }, options);
          });
        };
      };
      add.extend = sandbox.unavailable('test.extend()', 'test fixtures are not yet in the sandbox; set things up in beforeEach');
      add.scoped = add.extend;
      return add;
    }
    function makeSuite(flags) {
      var add = function (a, b, c) {
        var x = argsOf(a, b, c);
        tests.addSuite(flavor, x.name, x.fn, merge(x.options, flags), selfOf);
      };
      modifiers(add, flags, makeSuite, function (fn, row) { return function () { return fn.apply(this, row.args); }; });
      add['for'] = function (table) {
        var values = Array.prototype.slice.call(arguments, 1);
        return function (template, fn, options) {
          rowsOf(table, values).forEach(function (row, index) {
            var value = row.object !== null ? row.object : row.args.length === 1 ? row.args[0] : row.args;
            add(titleOf(template, row, index), function () { return fn.call(this, value); }, options);
          });
        };
      };
      return add;
    }
    function modifiers(add, flags, make, rowFn) {
      lazy(add, 'skip', function () { return make(merge(flags, { skip: true })); });
      lazy(add, 'only', function () { return make(merge(flags, { only: true })); });
      lazy(add, 'todo', function () { return make(merge(flags, { todo: true })); });
      lazy(add, 'fails', function () { return make(merge(flags, { fails: true })); });
      lazy(add, 'failing', function () { return make(merge(flags, { fails: true })); });
      // Tests run one after another in the sandbox; concurrent ones too.
      lazy(add, 'concurrent', function () { return make(flags); });
      lazy(add, 'sequential', function () { return make(flags); });
      lazy(add, 'shuffle', function () { return make(flags); });
      add.skipIf = function (condition) { return make(condition ? merge(flags, { skip: true }) : flags); };
      add.runIf = function (condition) { return make(condition ? flags : merge(flags, { skip: true })); };
      add.each = function (table) {
        var values = Array.prototype.slice.call(arguments, 1);
        return function (template, fn, options) {
          rowsOf(table, values).forEach(function (row, index) {
            add(titleOf(template, row, index), typeof fn === 'function' ? rowFn(fn, row) : fn, options);
          });
        };
      };
    }
    function hook(kind) {
      return function (a, b, c) {
        // mocha's hooks may have a title first: before('title', fn).
        var fn = typeof a === 'function' ? a : b;
        var timeout = typeof a === 'function' ? b : c;
        tests.addHook(flavor, kind, fn, { timeout: typeof timeout === 'number' ? (timeout === 0 ? Infinity : timeout) : timeout !== null && typeof timeout === 'object' ? timeout.timeout : undefined });
      };
    }
    var test = makeTest({});
    var describe = makeSuite({});
    return {
      describe: describe, it: test, test: test,
      xdescribe: describe.skip, xit: test.skip, xtest: test.skip, xspecify: test.skip, xcontext: describe.skip,
      fdescribe: describe.only, fit: test.only,
      context: describe, specify: test, suite: describe,
      before: hook('before'), after: hook('after'), beforeAll: hook('before'), afterAll: hook('after'),
      beforeEach: hook('beforeEach'), afterEach: hook('afterEach'),
      suiteSetup: hook('before'), suiteTeardown: hook('after'), setup: hook('beforeEach'), teardown: hook('afterEach'),
    };
  }

  // --- jest and vi ----------------------------------------------------------------------------

  var NO_MODULE_MOCKS = 'the sandbox does not replace modules; pass the dependency in, or spy on its methods with spyOn';
  var NO_FAKE_TIMERS = 'fake timers are not yet in the sandbox; its clock is virtual already, so a test that waits a minute takes no time';
  var stubbedGlobals = [];
  var stubbedEnv = [];

  function waitFor(callback, options, until) {
    var timeout = typeof options === 'number' ? options : options && options.timeout !== undefined ? options.timeout : 1000;
    var interval = options && typeof options === 'object' && options.interval !== undefined ? options.interval : 50;
    var started = sandbox.clock();
    return new Promise(function (resolve, reject) {
      function attempt() {
        var last;
        try {
          var value = callback();
          if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
            value.then(function (settled) { if (!until || settled) resolve(settled); else retry(new Error('the condition was not met')); }, retry);
            return;
          }
          if (!until || value) { resolve(value); return; }
          last = new Error('the condition was not met');
        } catch (error) {
          last = error;
        }
        retry(last);
      }
      function retry(error) {
        if (sandbox.clock() - started >= timeout) { reject(error instanceof Error ? error : new Error(String(error))); return; }
        sandbox.timers.setTimeout(attempt, interval);
      }
      attempt();
    });
  }

  function mockApi(label) {
    var api = {
      fn: function (implementation) { return mocks.fn(implementation, label); },
      spyOn: mocks.spyOn,
      isMockFunction: mocks.registry.isMock,
      clearAllMocks: function () { mocks.registry.clearAll(); return api; },
      resetAllMocks: function () { mocks.registry.resetAll(); return api; },
      restoreAllMocks: function () { mocks.registry.restoreAll(); return api; },
      mocked: function (value) { return value; },
      // Fake timers are never on, so turning them off has nothing to do.
      useRealTimers: function () { return api; },
      isFakeTimers: function () { return false; },
    };
    ['useFakeTimers', 'advanceTimersByTime', 'advanceTimersByTimeAsync', 'advanceTimersToNextTimer', 'advanceTimersToNextTimerAsync', 'runAllTimers', 'runAllTimersAsync',
      'runOnlyPendingTimers', 'runOnlyPendingTimersAsync', 'runAllTicks', 'setSystemTime', 'getMockedSystemTime', 'getRealSystemTime', 'getTimerCount', 'clearAllTimers', 'now', 'advanceTimersToNextFrame'].forEach(function (name) {
      api[name] = sandbox.unavailable(label.replace('.fn()', '') + '.' + name + '()', NO_FAKE_TIMERS);
    });
    ['mock', 'doMock', 'unmock', 'doUnmock', 'importActual', 'importMock', 'requireActual', 'requireMock', 'createMockFromModule', 'resetModules', 'isolateModules', 'isolateModulesAsync', 'setMock', 'enableAutomock', 'disableAutomock'].forEach(function (name) {
      api[name] = sandbox.unavailable(label.replace('.fn()', '') + '.' + name + '()', NO_MODULE_MOCKS);
    });
    return api;
  }
  var jest = mockApi('jest.fn()');
  jest.setTimeout = function (ms) { tests.setFileTimeout(ms === 0 ? Infinity : ms); return jest; };
  jest.retryTimes = function (count) { tests.setFileRetries(count); return jest; };
  jest.replaceProperty = function (object, key, value) {
    var before = Object.getOwnPropertyDescriptor(object, key);
    object[key] = value;
    return { restore: function () { Object.defineProperty(object, key, before); }, replaceValue: function (next) { object[key] = next; } };
  };
  jest.getSeed = function () { return 0; };
  // The names jest.fn() had before jest 26, which suites pinned to an older jest still call.
  jest.genMockFunction = function (implementation) { return mocks.fn(implementation, 'jest.fn()'); };
  jest.genMockFn = jest.genMockFunction;

  var vi = mockApi('vi.fn()');
  vi.hoisted = function (factory) { return factory(); };
  vi.waitFor = function (callback, options) { return waitFor(callback, options, false); };
  vi.waitUntil = function (callback, options) { return waitFor(callback, options, true); };
  vi.stubGlobal = function (name, value) {
    stubbedGlobals.push({ name: name, had: Object.prototype.hasOwnProperty.call(globalThis, name), descriptor: Object.getOwnPropertyDescriptor(globalThis, name) });
    globalThis[name] = value;
    return vi;
  };
  vi.unstubAllGlobals = function () {
    while (stubbedGlobals.length > 0) {
      var stub = stubbedGlobals.pop();
      if (stub.had) Object.defineProperty(globalThis, stub.name, stub.descriptor);
      else delete globalThis[stub.name];
    }
    return vi;
  };
  vi.stubEnv = function (name, value) {
    var env = sandbox.builtin('process').env;
    stubbedEnv.push({ name: name, had: Object.prototype.hasOwnProperty.call(env, name), value: env[name] });
    if (value === undefined) delete env[name];
    else env[name] = String(value);
    return vi;
  };
  vi.unstubAllEnvs = function () {
    var env = sandbox.builtin('process').env;
    while (stubbedEnv.length > 0) {
      var stub = stubbedEnv.pop();
      if (stub.had) env[stub.name] = stub.value;
      else delete env[stub.name];
    }
    return vi;
  };
  vi.setConfig = sandbox.unavailable('vi.setConfig()', 'not yet in the sandbox; pass a timeout to the test instead');
  vi.resetConfig = function () { return vi; };
  vi.dynamicImportSettled = function () { return Promise.resolve(); };

  // Types are checked by the compiler, not when a test runs: these take anything and check nothing at run time.
  var typeCheck = new Proxy(function () {}, { get: function (target, key) { return key === 'then' ? undefined : typeCheck; }, apply: function () { return typeCheck; } });

  var unavailableChai = function (what) {
    return new Proxy(function () {}, {
      get: function (target, key) { if (key === 'then' || typeof key === 'symbol') return undefined; throw sandbox.notInSandbox(what + '.' + String(key), 'vitest\'s chai assertions are not in the sandbox; use expect, or import chai from node_modules'); },
      apply: function () { throw sandbox.notInSandbox(what + '()', 'vitest\'s chai assertions are not in the sandbox; use expect, or import chai from node_modules'); },
    });
  };

  function testHooks() {
    return {
      onTestFinished: function (fn) { var run = tests.current(); if (run === null) throw new Error('onTestFinished() was called outside a test'); run.finishers.push(fn); },
      onTestFailed: function (fn) { var run = tests.current(); if (run === null) throw new Error('onTestFailed() was called outside a test'); run.failers.push(fn); },
    };
  }

  var modules = {};
  modules.vitest = function () {
    var api = makeInterface('vitest');
    var hooks = testHooks();
    var vitest = {
      describe: api.describe, suite: api.describe, it: api.it, test: api.test,
      beforeAll: api.beforeAll, afterAll: api.afterAll, beforeEach: api.beforeEach, afterEach: api.afterEach,
      onTestFinished: hooks.onTestFinished, onTestFailed: hooks.onTestFailed,
      expect: sandbox.expect, vi: vi, vitest: vi,
      expectTypeOf: typeCheck, assertType: function () {},
      assert: unavailableChai('assert'), chai: unavailableChai('chai'), should: unavailableChai('should'),
      bench: sandbox.unavailable('bench()', 'the sandbox runs tests, not benchmarks'),
      inject: sandbox.unavailable('inject()', 'the sandbox has no vitest config to provide values'),
      createExpect: function () { return sandbox.expect; },
    };
    return vitest;
  };
  modules['@jest/globals'] = function () {
    var api = makeInterface('jest');
    return {
      describe: api.describe, it: api.it, test: api.test, xdescribe: api.xdescribe, xit: api.xit, xtest: api.xtest, fdescribe: api.fdescribe, fit: api.fit,
      beforeAll: api.beforeAll, afterAll: api.afterAll, beforeEach: api.beforeEach, afterEach: api.afterEach,
      expect: sandbox.expect, jest: jest,
    };
  };
  modules.expect = function () {
    var expect = sandbox.expect;
    expect.expect = expect;
    return expect;
  };
  modules['@jest/expect'] = function () { return { expect: sandbox.expect, jestExpect: sandbox.expect }; };
  modules.mocha = function () {
    var api = makeInterface('jest');
    var mocha = sandbox.unavailable('new Mocha()', 'the sandbox runs mocha\'s tests itself, with run_tests');
    Object.keys(api).forEach(function (key) { mocha[key] = api[key]; });
    return mocha;
  };
  var made = {};
  sandbox.defineInterface = function (name, factory) { modules[name] = factory; };
  sandbox.interfaceNames = function () { return Object.keys(modules); };
  sandbox.interfaceModule = function (name) {
    if (!Object.prototype.hasOwnProperty.call(made, name)) made[name] = modules[name]();
    return made[name];
  };

  // The globals mocha and jest define, and vitest with globals on: 'jest' or 'vitest' for how tests are called.
  var installed = {};
  sandbox.installGlobals = function (flavor) {
    var api = makeInterface(flavor);
    var hooks = testHooks();
    Object.keys(api).forEach(function (key) { installed[key] = api[key]; });
    installed.expect = sandbox.expect;
    installed.jest = jest;
    installed.vi = vi;
    installed.onTestFinished = hooks.onTestFinished;
    installed.onTestFailed = hooks.onTestFailed;
    Object.keys(installed).forEach(function (key) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, enumerable: false, value: installed[key] });
    });
  };
  // Between files: what one file stubbed is put back.
  sandbox.resetInterfaces = function () {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    mocks.registry.restoreAll();
    mocks.registry.reset();
    sandbox.expect.resetTesters();
  };
}`;
