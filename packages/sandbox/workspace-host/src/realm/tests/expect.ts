// jest's and vitest's `expect` for the test runner (18.3 step 5): the matchers,
// `.not`, `.resolves` and `.rejects`, the asymmetric matchers, `expect.extend`
// and the counts `expect.assertions` and `expect.hasAssertions` check.
//
// What it does not have says so when it is called: snapshots (the sandbox
// keeps no snapshot files), `expect.poll`, and chai's chains on vitest's
// expect (`expect(x).to.equal(y)`), for which chai itself can be imported from
// node_modules.

/** An expression: `function (sandbox)` that sets `sandbox.expect`. */
export const EXPECT: string = String.raw`function (sandbox) {
  var util = sandbox.builtin('util');
  var assert = sandbox.builtin('assert');
  var hasOwn = function (object, key) { return Object.prototype.hasOwnProperty.call(object, key); };
  function show(value) { return util.inspect(value, { depth: 4, breakLength: Infinity }); }

  // --- asymmetric matchers --------------------------------------------------------------

  function Asymmetric(name, sample, inverse, test) {
    this.name = name;
    this.sample = sample;
    this.inverse = inverse;
    this.test = test;
  }
  Asymmetric.prototype.asymmetricMatch = function (other) { var matched = this.test(other); return this.inverse ? !matched : matched; };
  Asymmetric.prototype.toString = function () { return (this.inverse ? 'Not' : '') + this.name; };
  Asymmetric.prototype.toAsymmetricMatcher = function () { return this.toString() + (this.sample === undefined ? '' : ' ' + show(this.sample)); };
  Asymmetric.prototype[Symbol.for('nodejs.util.inspect.custom')] = function () { return this.toAsymmetricMatcher(); };
  function isAsymmetric(value) { return value !== null && typeof value === 'object' && typeof value.asymmetricMatch === 'function'; }

  function anyOf(Kind) {
    if (Kind === undefined) throw new TypeError('any() expects to be passed a constructor function. Please pass one or use anything() to match any object.');
    return new Asymmetric('Any', Kind, false, function (value) {
      if (Kind === String) return typeof value === 'string' || value instanceof String;
      if (Kind === Number) return typeof value === 'number' || value instanceof Number;
      if (Kind === Boolean) return typeof value === 'boolean' || value instanceof Boolean;
      if (Kind === Function) return typeof value === 'function';
      if (Kind === BigInt) return typeof value === 'bigint';
      if (Kind === Symbol) return typeof value === 'symbol';
      if (Kind === Object) return value !== null && typeof value === 'object';
      return value instanceof Kind;
    });
  }
  function asymmetrics(inverse) {
    return {
      arrayContaining: function (sample) {
        return new Asymmetric('ArrayContaining', sample, inverse, function (value) {
          return Array.isArray(value) && sample.every(function (item) { return value.some(function (got) { return equals(got, item, false); }); });
        });
      },
      objectContaining: function (sample) {
        return new Asymmetric('ObjectContaining', sample, inverse, function (value) {
          if (value === null || value === undefined) return false;
          return Reflect.ownKeys(sample).every(function (key) { return hasProperty(value, key) && equals(value[key], sample[key], false); });
        });
      },
      stringContaining: function (sample) {
        if (typeof sample !== 'string') throw new Error('Expected is not a string');
        return new Asymmetric('StringContaining', sample, inverse, function (value) { return typeof value === 'string' && value.indexOf(sample) >= 0; });
      },
      stringMatching: function (sample) {
        var pattern = typeof sample === 'string' ? new RegExp(sample) : sample;
        return new Asymmetric('StringMatching', sample, inverse, function (value) { return typeof value === 'string' && pattern.test(value); });
      },
      closeTo: function (sample, digits) {
        var precision = digits === undefined ? 2 : digits;
        return new Asymmetric('CloseTo', sample, inverse, function (value) {
          if (typeof value !== 'number') return false;
          if (value === Infinity && sample === Infinity) return true;
          if (value === -Infinity && sample === -Infinity) return true;
          return Math.abs(sample - value) < Math.pow(10, -precision) / 2;
        });
      },
    };
  }
  function hasProperty(object, key) {
    for (var at = Object(object); at !== null; at = Object.getPrototypeOf(at)) if (hasOwn(at, key)) return true;
    return false;
  }

  // --- equality, as jest has it: toEqual leaves out undefined properties and does not compare classes -----

  var testers = [];
  function equals(a, b, strict, seen) {
    seen = seen || [];
    if (isAsymmetric(b)) return b.asymmetricMatch(a);
    if (isAsymmetric(a)) return a.asymmetricMatch(b);
    for (var t = 0; t < testers.length; t++) {
      var said = testers[t].call({ equals: function (x, y) { return equals(x, y, strict, seen); } }, a, b, testers);
      if (said !== undefined) return said;
    }
    if (Object.is(a, b)) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    var tagA = Object.prototype.toString.call(a);
    if (tagA !== Object.prototype.toString.call(b)) return false;
    if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b) && a.constructor !== b.constructor) return false;
    for (var s = 0; s < seen.length; s++) if (seen[s][0] === a) return seen[s][1] === b;
    if (a instanceof Date) return Object.is(a.getTime(), b.getTime());
    if (a instanceof RegExp) return a.source === b.source && a.flags === b.flags;
    if (a instanceof Error) {
      if (a.message !== b.message || a.name !== b.name) return false;
    }
    if (a instanceof Number || a instanceof String || a instanceof Boolean) return Object.is(a.valueOf(), b.valueOf());
    if (ArrayBuffer.isView(a) || a instanceof ArrayBuffer) {
      var x = a instanceof ArrayBuffer ? new Uint8Array(a) : new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      var y = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      if (x.length !== y.length || a.constructor !== b.constructor) return false;
      for (var i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
      return true;
    }
    var inner = seen.concat([[a, b]]);
    if (a instanceof Map) {
      if (a.size !== b.size) return false;
      var mapOk = true;
      a.forEach(function (value, key) {
        if (!mapOk) return;
        if (b.has(key)) { mapOk = equals(value, b.get(key), strict, inner); return; }
        var found = false;
        b.forEach(function (other, otherKey) { if (!found && equals(key, otherKey, strict, inner) && equals(value, other, strict, inner)) found = true; });
        mapOk = found;
      });
      return mapOk;
    }
    if (a instanceof Set) {
      if (a.size !== b.size) return false;
      var setOk = true;
      a.forEach(function (value) {
        if (!setOk || b.has(value)) return;
        var found = false;
        b.forEach(function (other) { if (!found && equals(value, other, strict, inner)) found = true; });
        setOk = found;
      });
      return setOk;
    }
    if (Array.isArray(a) && a.length !== b.length) return false;
    var keysA = keysOf(a, strict);
    var keysB = keysOf(b, strict);
    if (keysA.length !== keysB.length) return false;
    for (var k = 0; k < keysA.length; k++) {
      var key = keysA[k];
      if (!hasOwn(b, key) || !equals(a[key], b[key], strict, inner)) return false;
    }
    if (Array.isArray(a) && !strict) {
      for (var e = 0; e < a.length; e++) if (!equals(a[e], b[e], strict, inner)) return false;
    }
    return true;
  }
  function keysOf(object, strict) {
    var keys = Object.keys(object).filter(function (key) { return strict || object[key] !== undefined; });
    Object.getOwnPropertySymbols(object).forEach(function (symbol) {
      if (Object.getOwnPropertyDescriptor(object, symbol).enumerable && (strict || object[symbol] !== undefined)) keys.push(symbol);
    });
    return keys;
  }
  // toMatchObject: every property expected is there and matches; arrays match item by item.
  function subset(actual, expected, seen) {
    seen = seen || [];
    if (isAsymmetric(expected)) return expected.asymmetricMatch(actual);
    if (expected === null || typeof expected !== 'object' || expected instanceof Date || expected instanceof RegExp || expected instanceof Map || expected instanceof Set || ArrayBuffer.isView(expected)) return equals(actual, expected, false);
    if (actual === null || typeof actual !== 'object') return false;
    if (Array.isArray(expected)) {
      if (!Array.isArray(actual) || actual.length !== expected.length) return false;
      return expected.every(function (item, i) { return subset(actual[i], item, seen); });
    }
    if (seen.indexOf(expected) >= 0) return true;
    var inner = seen.concat([expected]);
    return Reflect.ownKeys(expected).every(function (key) {
      if (!Object.getOwnPropertyDescriptor(expected, key).enumerable) return true;
      return hasProperty(actual, key) && subset(actual[key], expected[key], inner);
    });
  }

  // --- failing --------------------------------------------------------------------------

  function fail(hint, text, actual, expected) {
    var error = new assert.AssertionError({ message: hint + '\n\n' + text, actual: actual, expected: expected, operator: 'expect' });
    error.generatedMessage = true;
    return error;
  }
  function hint(name, not, promise, args) {
    return 'expect(received).' + (promise ? promise + '.' : '') + (not ? 'not.' : '') + name + '(' + (args === undefined ? 'expected' : args) + ')';
  }

  // --- the matchers ---------------------------------------------------------------------
  // Each takes the received value and its arguments, with this.isNot, and returns { pass, message }.

  function isMock(value) { return typeof value === 'function' && value._isMockFunction === true; }
  function needMock(received, name) {
    if (!isMock(received)) throw new TypeError('expect(received).' + name + '(): received value must be a mock or spy function. Received ' + show(received));
  }
  function calls(received) { return received.mock.calls; }
  function sizeOf(value) { return value === null || value === undefined ? undefined : value.length; }

  function thrownBy(received, promise) {
    if (promise === 'rejects') return { threw: true, value: received };
    if (typeof received !== 'function') throw new TypeError('expect(received).toThrow(): received value must be a function, or a promise with .rejects. Received ' + show(received));
    try { received(); } catch (error) { return { threw: true, value: error }; }
    return { threw: false };
  }
  function messageOf(value) { return value !== null && typeof value === 'object' && 'message' in value ? String(value.message) : String(value); }

  var matchers = {
    toBe: function (received, expected) {
      return { pass: Object.is(received, expected), message: function () {
        var same = !Object.is(received, expected) && equals(received, expected, true) ? '\n\nIf it should pass with deep equality, replace "toBe" with "toStrictEqual"' : '';
        return 'Expected: ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived: ' + show(received) + same;
      } };
    },
    toEqual: function (received, expected) {
      return { pass: equals(received, expected, false), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived: ' + show(received); } };
    },
    toStrictEqual: function (received, expected) {
      return { pass: equals(received, expected, true), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived: ' + show(received); } };
    },
    toMatchObject: function (received, expected) {
      if (received === null || typeof received !== 'object') throw new TypeError('expect(received).toMatchObject(expected): received value must be a non-null object. Received ' + show(received));
      return { pass: subset(received, expected), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived: ' + show(received); } };
    },
    toMatch: function (received, expected) {
      if (typeof received !== 'string') throw new TypeError('expect(received).toMatch(expected): received value must be a string. Received ' + show(received));
      var pass = typeof expected === 'string' ? received.indexOf(expected) >= 0 : new RegExp(expected.source, expected.flags.replace('g', '')).test(received);
      return { pass: pass, message: function () { return 'Expected ' + (typeof expected === 'string' ? 'substring' : 'pattern') + ': ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived string: ' + show(received); } };
    },
    toContain: function (received, expected) {
      var pass;
      if (typeof received === 'string') pass = received.indexOf(String(expected)) >= 0;
      else if (received !== null && received !== undefined && typeof received[Symbol.iterator] === 'function') pass = Array.from(received).some(function (item) { return Object.is(item, expected) || item === expected; });
      else if (received !== null && typeof received === 'object' && typeof received.contains === 'function') pass = received.contains(expected);
      else throw new TypeError('expect(received).toContain(expected): received value must not be null nor undefined, and must be iterable. Received ' + show(received));
      return { pass: pass, message: function () { return 'Expected value: ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived: ' + show(received); } };
    },
    toContainEqual: function (received, expected) {
      var pass = Array.from(received).some(function (item) { return equals(item, expected, false); });
      return { pass: pass, message: function () { return 'Expected value: ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived: ' + show(received); } };
    },
    toHaveLength: function (received, expected) {
      var length = sizeOf(received);
      if (typeof length !== 'number') throw new TypeError('expect(received).toHaveLength(expected): received value must have a length property whose value must be a number. Received ' + show(received));
      return { pass: length === expected, message: function () { return 'Expected length: ' + (this.isNot ? 'not ' : '') + expected + '\nReceived length: ' + length + '\nReceived: ' + show(received); } };
    },
    toHaveProperty: function (received, path, value) {
      var parts = Array.isArray(path) ? path : String(path).replace(/\[(\w+)\]/g, '.$1').split('.').filter(function (part, i, all) { return !(part === '' && all.length > 1); });
      var at = received;
      var found = true;
      for (var i = 0; i < parts.length; i++) {
        if (at === null || at === undefined || !hasProperty(at, parts[i])) { found = false; break; }
        at = at[parts[i]];
      }
      var withValue = arguments.length >= 3;
      var pass = found && (!withValue || equals(at, value, false));
      return { pass: pass, message: function () {
        return 'Expected path: ' + show(path) + (!withValue ? '' : '\nExpected value: ' + (this.isNot ? 'not ' : '') + show(value)) + (found ? '\nReceived value: ' + show(at) : '\nReceived: ' + show(received));
      } };
    },
    toBeTruthy: function (received) { return { pass: !!received, message: function () { return 'Received: ' + show(received); } }; },
    toBeFalsy: function (received) { return { pass: !received, message: function () { return 'Received: ' + show(received); } }; },
    toBeNull: function (received) { return { pass: received === null, message: function () { return 'Received: ' + show(received); } }; },
    toBeUndefined: function (received) { return { pass: received === undefined, message: function () { return 'Received: ' + show(received); } }; },
    toBeDefined: function (received) { return { pass: received !== undefined, message: function () { return 'Received: ' + show(received); } }; },
    toBeNaN: function (received) { return { pass: typeof received === 'number' && received !== received, message: function () { return 'Received: ' + show(received); } }; },
    toBeNullable: function (received) { return { pass: received === null || received === undefined, message: function () { return 'Received: ' + show(received); } }; },
    toBeTypeOf: function (received, type) { return { pass: typeof received === type, message: function () { return 'Expected type: ' + (this.isNot ? 'not ' : '') + type + '\nReceived type: ' + typeof received; } }; },
    toBeInstanceOf: function (received, Kind) {
      return { pass: received !== null && received !== undefined && Object(received) instanceof Kind, message: function () { return 'Expected constructor: ' + (this.isNot ? 'not ' : '') + (Kind && Kind.name) + '\nReceived: ' + show(received); } };
    },
    toBeOneOf: function (received, options) {
      return { pass: options.some(function (option) { return equals(received, option, false); }), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + 'one of ' + show(options) + '\nReceived: ' + show(received); } };
    },
    toSatisfy: function (received, predicate) { return { pass: !!predicate(received), message: function () { return 'Received: ' + show(received); } }; },
    toBeCloseTo: function (received, expected, digits) {
      var precision = digits === undefined ? 2 : digits;
      var pass = received === expected || Math.abs(expected - received) < Math.pow(10, -precision) / 2;
      return { pass: pass, message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived: ' + show(received) + '\n\nExpected precision: ' + precision + '\nExpected difference: < ' + Math.pow(10, -precision) / 2 + '\nReceived difference: ' + Math.abs(expected - received); } };
    },
    toThrow: function (received, expected) {
      var thrown = thrownBy(received, this.promise);
      var pass = thrown.threw;
      if (pass && expected !== undefined) {
        var error = thrown.value;
        if (typeof expected === 'string') pass = messageOf(error).indexOf(expected) >= 0;
        else if (expected instanceof RegExp) pass = expected.test(messageOf(error));
        else if (typeof expected === 'function') pass = error instanceof expected;
        else if (isAsymmetric(expected)) pass = expected.asymmetricMatch(error);
        else if (expected !== null && typeof expected === 'object') pass = messageOf(error) === messageOf(expected);
      }
      return { pass: pass, message: function () {
        var wanted = expected === undefined ? '' : (typeof expected === 'function' ? 'Expected constructor: ' + expected.name : 'Expected ' + (typeof expected === 'string' ? 'substring' : expected instanceof RegExp ? 'pattern' : 'message') + ': ' + show(expected instanceof Error ? expected.message : expected)) + '\n';
        return wanted + (thrown.threw ? 'Received ' + (this.promise === 'rejects' ? 'rejection' : 'error') + ': ' + show(thrown.value) : 'Received function did not throw');
      } };
    },
    toMatchInlineSnapshot: function (received, properties, snapshot) {
      if (typeof properties === 'string' && snapshot === undefined) { snapshot = properties; properties = undefined; }
      if (properties !== undefined) throw sandbox.notInSandbox('expect(...).toMatchInlineSnapshot() with property matchers', 'it is not yet in the sandbox');
      if (typeof snapshot !== 'string') throw sandbox.notInSandbox('expect(...).toMatchInlineSnapshot() without its snapshot', 'writing a snapshot into the test file needs a runner that writes files, which the sandbox\'s does not');
      var result = sandbox.snapshotMatches([received], snapshot);
      return { pass: result.pass, message: function () { return 'Snapshot:\n' + result.wanted + '\n\nReceived:\n' + result.printed; } };
    },
    toThrowErrorMatchingInlineSnapshot: function (received, snapshot) {
      if (typeof snapshot !== 'string') throw sandbox.notInSandbox('expect(...).toThrowErrorMatchingInlineSnapshot() without its snapshot', 'writing a snapshot into the test file needs a runner that writes files, which the sandbox\'s does not');
      var thrown = thrownBy(received, this.promise);
      if (!thrown.threw) return { pass: false, message: function () { return 'Received function did not throw'; } };
      var error = thrown.value;
      // vitest prints the error, jest its message.
      var result = sandbox.snapshotMatches(error !== null && typeof error === 'object' && 'message' in error ? [error, error.message] : [error], snapshot);
      return { pass: result.pass, message: function () { return 'Snapshot:\n' + result.wanted + '\n\nReceived:\n' + result.printed; } };
    },
    toHaveBeenCalled: function (received) {
      needMock(received, 'toHaveBeenCalled');
      return { pass: calls(received).length > 0, message: function () { return 'Expected number of calls: ' + (this.isNot ? '0' : '>= 1') + '\nReceived number of calls: ' + calls(received).length; } };
    },
    toHaveBeenCalledOnce: function (received) {
      needMock(received, 'toHaveBeenCalledOnce');
      return { pass: calls(received).length === 1, message: function () { return 'Expected number of calls: ' + (this.isNot ? 'not ' : '') + '1\nReceived number of calls: ' + calls(received).length; } };
    },
    toHaveBeenCalledTimes: function (received, times) {
      needMock(received, 'toHaveBeenCalledTimes');
      return { pass: calls(received).length === times, message: function () { return 'Expected number of calls: ' + (this.isNot ? 'not ' : '') + times + '\nReceived number of calls: ' + calls(received).length; } };
    },
    toHaveBeenCalledWith: function (received) {
      needMock(received, 'toHaveBeenCalledWith');
      var expected = Array.prototype.slice.call(arguments, 1);
      return { pass: calls(received).some(function (args) { return equals(args, expected, false); }), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived calls: ' + show(calls(received)); } };
    },
    toHaveBeenLastCalledWith: function (received) {
      needMock(received, 'toHaveBeenLastCalledWith');
      var expected = Array.prototype.slice.call(arguments, 1);
      var all = calls(received);
      return { pass: all.length > 0 && equals(all[all.length - 1], expected, false), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived last call: ' + show(all[all.length - 1]); } };
    },
    toHaveBeenNthCalledWith: function (received, n) {
      needMock(received, 'toHaveBeenNthCalledWith');
      var expected = Array.prototype.slice.call(arguments, 2);
      var all = calls(received);
      return { pass: all.length >= n && equals(all[n - 1], expected, false), message: function () { return 'Expected call ' + n + ': ' + (this.isNot ? 'not ' : '') + show(expected) + '\nReceived: ' + show(all[n - 1]); } };
    },
    toHaveReturned: function (received) {
      needMock(received, 'toHaveReturned');
      var count = received.mock.results.filter(function (r) { return r.type === 'return'; }).length;
      return { pass: count > 0, message: function () { return 'Received number of returns: ' + count; } };
    },
    toHaveReturnedTimes: function (received, times) {
      needMock(received, 'toHaveReturnedTimes');
      var count = received.mock.results.filter(function (r) { return r.type === 'return'; }).length;
      return { pass: count === times, message: function () { return 'Expected number of returns: ' + (this.isNot ? 'not ' : '') + times + '\nReceived number of returns: ' + count; } };
    },
    toHaveReturnedWith: function (received, value) {
      needMock(received, 'toHaveReturnedWith');
      return { pass: received.mock.results.some(function (r) { return r.type === 'return' && equals(r.value, value, false); }), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + show(value) + '\nReceived: ' + show(received.mock.results); } };
    },
    toHaveLastReturnedWith: function (received, value) {
      needMock(received, 'toHaveLastReturnedWith');
      var results = received.mock.results;
      var last = results[results.length - 1];
      return { pass: last !== undefined && last.type === 'return' && equals(last.value, value, false), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + show(value) + '\nReceived: ' + show(last); } };
    },
    toHaveNthReturnedWith: function (received, n, value) {
      needMock(received, 'toHaveNthReturnedWith');
      var result = received.mock.results[n - 1];
      return { pass: result !== undefined && result.type === 'return' && equals(result.value, value, false), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + show(value) + '\nReceived: ' + show(result); } };
    },
  };
  function compare(name, op) {
    matchers[name] = function (received, expected) {
      if (typeof received !== 'number' && typeof received !== 'bigint') throw new TypeError('expect(received).' + name + '(expected): received value must be a number or bigint. Received ' + show(received));
      return { pass: op(received, expected), message: function () { return 'Expected: ' + (this.isNot ? 'not ' : '') + name.replace('toBe', '').replace(/([A-Z])/g, ' $1').trim().toLowerCase() + ' ' + show(expected) + '\nReceived: ' + show(received); } };
    };
  }
  compare('toBeGreaterThan', function (a, b) { return a > b; });
  compare('toBeGreaterThanOrEqual', function (a, b) { return a >= b; });
  compare('toBeLessThan', function (a, b) { return a < b; });
  compare('toBeLessThanOrEqual', function (a, b) { return a <= b; });
  var ALIASES = {
    toThrowError: 'toThrow', toBeCalled: 'toHaveBeenCalled', toBeCalledTimes: 'toHaveBeenCalledTimes', toBeCalledWith: 'toHaveBeenCalledWith',
    lastCalledWith: 'toHaveBeenLastCalledWith', toHaveBeenLastCalledWith: 'toHaveBeenLastCalledWith', nthCalledWith: 'toHaveBeenNthCalledWith',
    toReturn: 'toHaveReturned', toReturnTimes: 'toHaveReturnedTimes', toReturnWith: 'toHaveReturnedWith', lastReturnedWith: 'toHaveLastReturnedWith',
    nthReturnedWith: 'toHaveNthReturnedWith', toBeCalledOnce: 'toHaveBeenCalledOnce',
  };
  Object.keys(ALIASES).forEach(function (alias) { matchers[alias] = matchers[ALIASES[alias]]; });
  var NO_SNAPSHOTS = ['toMatchSnapshot', 'toThrowErrorMatchingSnapshot', 'toMatchFileSnapshot'];
  var CHAI = ['to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same', 'but', 'does', 'still', 'also', 'deep', 'should'];

  // --- expect(received) ---------------------------------------------------------------------

  function counted() {
    var run = sandbox.tests.current();
    if (run !== null) run.expectCalls++;
  }
  function utils() {
    return {
      printReceived: show, printExpected: show, stringify: show,
      matcherHint: function (name) { return 'expect(received).' + name + '(expected)'; },
      diff: function (a, b) { return 'Expected: ' + show(b) + '\nReceived: ' + show(a); },
      equals: function (a, b) { return equals(a, b, false); },
    };
  }
  function apply(name, received, args, not, promise) {
    var context = { isNot: not, promise: promise || '', equals: function (a, b) { return equals(a, b, false); }, utils: utils(), customTesters: testers };
    var result = matchers[name].apply(context, [received].concat(args));
    var settle = function (outcome) {
      if (outcome === null || typeof outcome !== 'object' || typeof outcome.pass !== 'boolean') throw new Error('the matcher ' + name + ' did not return { pass, message }');
      if (outcome.pass === not) {
        var text = typeof outcome.message === 'function' ? outcome.message.call(context) : String(outcome.message === undefined ? '' : outcome.message);
        throw fail(hint(name, not, promise), text, received, args[0]);
      }
    };
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') return result.then(settle);
    settle(result);
    return undefined;
  }
  function chain(received, not, promise) {
    var target = {};
    Object.keys(matchers).forEach(function (name) {
      target[name] = function () {
        counted();
        var args = Array.prototype.slice.call(arguments);
        if (promise === undefined) return apply(name, received, args, not, undefined);
        if (received === null || typeof received !== 'object' && typeof received !== 'function') {
          return Promise.reject(fail(hint(name, not, promise), 'received value must be a promise or a function returning a promise\nReceived: ' + show(received)));
        }
        var settled = typeof received === 'function' ? received() : received;
        return Promise.resolve(settled).then(function (value) {
          if (promise === 'rejects') throw fail(hint(name, not, promise), 'Received promise resolved instead of rejected\nResolved to value: ' + show(value), value);
          return apply(name, value, args, not, promise);
        }, function (reason) {
          if (promise === 'resolves') throw fail(hint(name, not, promise), 'Received promise rejected instead of resolved\nRejected to value: ' + show(reason), reason);
          return apply(name, reason, args, not, promise);
        });
      };
    });
    NO_SNAPSHOTS.forEach(function (name) { target[name] = sandbox.unavailable('expect(...).' + name + '()', 'the sandbox keeps no snapshot files'); });
    CHAI.forEach(function (word) {
      Object.defineProperty(target, word, { get: function () { throw sandbox.notInSandbox('chai\'s chain expect(...).' + word, 'the sandbox\'s expect has jest\'s matchers only; import chai from node_modules for its assertions'); } });
    });
    return target;
  }
  function expect(received, message) {
    var target = chain(received, false, undefined);
    Object.defineProperty(target, 'not', { get: function () { return chain(received, true, undefined); } });
    Object.defineProperty(target, 'resolves', { get: function () { var c = chain(received, false, 'resolves'); c.not = chain(received, true, 'resolves'); return c; } });
    Object.defineProperty(target, 'rejects', { get: function () { var c = chain(received, false, 'rejects'); c.not = chain(received, true, 'rejects'); return c; } });
    if (message !== undefined) {
      Object.keys(matchers).forEach(function (name) {
        var inner = target[name];
        target[name] = function () {
          try { var out = inner.apply(target, arguments); } catch (error) { if (error && typeof error === 'object') error.message = message + ': ' + error.message; throw error; }
          return out;
        };
      });
    }
    return target;
  }

  var plain = asymmetrics(false);
  Object.keys(plain).forEach(function (name) { expect[name] = plain[name]; });
  expect.not = asymmetrics(true);
  expect.anything = function () { return new Asymmetric('Anything', undefined, false, function (value) { return value !== null && value !== undefined; }); };
  expect.any = anyOf;
  expect.assertions = function (count) {
    var run = sandbox.tests.current();
    if (run === null) throw new Error('expect.assertions() was called outside a test');
    run.expected = count;
  };
  expect.hasAssertions = function () {
    var run = sandbox.tests.current();
    if (run === null) throw new Error('expect.hasAssertions() was called outside a test');
    run.hasAssertions = true;
  };
  expect.extend = function (more) {
    Object.keys(more).forEach(function (name) {
      matchers[name] = more[name];
      var asymmetric = function (inverse) {
        return function () {
          var args = Array.prototype.slice.call(arguments);
          return new Asymmetric(name, args, inverse, function (value) { return more[name].apply({ isNot: inverse, promise: '', equals: function (a, b) { return equals(a, b, false); }, utils: utils() }, [value].concat(args)).pass; });
        };
      };
      expect[name] = asymmetric(false);
      expect.not[name] = asymmetric(true);
    });
  };
  expect.addEqualityTesters = function (more) { more.forEach(function (tester) { testers.push(tester); }); };
  expect.getState = function () {
    var run = sandbox.tests.current();
    return { currentTestName: run === null ? undefined : run.name, testPath: sandbox.file, assertionCalls: run === null ? 0 : run.expectCalls, expectedAssertionsNumber: run === null ? null : run.expected === undefined ? null : run.expected, isExpectingAssertions: run !== null && run.hasAssertions };
  };
  expect.setState = function () {};
  expect.soft = function (received, message) { return expect(received, message); };
  expect.unreachable = function (message) { throw fail('expect.unreachable()', message === undefined ? 'this line should never be reached' : message); };
  expect.poll = sandbox.unavailable('expect.poll()', 'not yet in the sandbox; await the value and call expect on it');
  expect.addSnapshotSerializer = sandbox.unavailable('expect.addSnapshotSerializer()', 'the sandbox keeps no snapshot files');
  expect.equals = function (a, b) { return equals(a, b, false); };
  expect.resetTesters = function () { testers = []; };
  sandbox.expect = expect;
  sandbox.equals = equals;
  return expect;
}`;
