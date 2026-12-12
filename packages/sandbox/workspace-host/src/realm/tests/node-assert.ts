// node:assert in the test runner (18.3 step 5): the strict functions of
// `node:assert/strict`, and the legacy ones of `node:assert`, whose `equal` is
// `==` and whose `deepEqual` ignores prototypes, as in Node. The deep
// comparison is shared with util.isDeepStrictEqual and with `expect`.

/** A built-in module of the runner: `function (require, sandbox)` returning its exports. */
export const NODE_ASSERT: string = String.raw`function (require, sandbox) {
  var util = require('util');
  var show = function (value) { return util.inspect(value, { depth: 4, breakLength: Infinity }); };
  var tag = function (value) { return Object.prototype.toString.call(value); };

  function AssertionError(options) {
    var message = options.message !== undefined ? String(options.message) : options.operator + ' failed';
    var error = new Error(message);
    Object.setPrototypeOf(error, AssertionError.prototype);
    error.name = 'AssertionError';
    error.code = 'ERR_ASSERTION';
    error.actual = options.actual;
    error.expected = options.expected;
    error.operator = options.operator;
    error.generatedMessage = options.generated === true;
    return error;
  }
  AssertionError.prototype = Object.create(Error.prototype);
  AssertionError.prototype.constructor = AssertionError;
  AssertionError.prototype.name = 'AssertionError';

  // --- deep equality, strict or loose, as Node compares -----------------------------------

  function deepEqual(a, b, strict, memo) {
    if (strict ? Object.is(a, b) : a == b || (a !== a && b !== b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
      if (!strict && (typeof a !== 'object' || a === null) && (typeof b !== 'object' || b === null)) return a == b || (a !== a && b !== b);
      return false;
    }
    if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    if (tag(a) !== tag(b)) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    for (var s = 0; s < memo.length; s++) if (memo[s][0] === a && memo[s][1] === b) return true;
    memo = memo.concat([[a, b]]);
    if (a instanceof Date) { if (a.getTime() !== b.getTime()) return false; }
    else if (a instanceof RegExp) { if (String(a) !== String(b) || a.lastIndex !== b.lastIndex) return false; }
    else if (a instanceof Error) { if (a.message !== b.message || a.name !== b.name) return false; }
    // Boxed primitives have no keys of their own to compare: their values are compared, as in Node.
    if ((a instanceof Number || a instanceof String || a instanceof Boolean) && !Object.is(a.valueOf(), b.valueOf())) return false;
    // A data view and a buffer have no elements to compare: their bytes are compared, as in Node.
    if (a instanceof DataView || a instanceof ArrayBuffer) {
      var bytesA = a instanceof DataView ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a);
      var bytesB = b instanceof DataView ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);
      if (bytesA.length !== bytesB.length) return false;
      for (var d = 0; d < bytesA.length; d++) if (bytesA[d] !== bytesB[d]) return false;
      return true;
    }
    if (ArrayBuffer.isView(a)) {
      if (a.length !== b.length) return false;
      for (var v = 0; v < a.length; v++) if (!(strict ? Object.is(a[v], b[v]) : a[v] == b[v])) return false;
    }
    if (a instanceof Map) {
      if (!(b instanceof Map) || a.size !== b.size) return false;
      var entriesB = Array.from(b.entries());
      var mapOk = true;
      a.forEach(function (value, key) {
        if (!mapOk) return;
        if (b.has(key)) { mapOk = deepEqual(value, b.get(key), strict, memo); return; }
        if (typeof key !== 'object' || key === null) { mapOk = false; return; }
        mapOk = entriesB.some(function (entry) { return deepEqual(key, entry[0], strict, memo) && deepEqual(value, entry[1], strict, memo); });
      });
      if (!mapOk) return false;
    } else if (a instanceof Set) {
      if (!(b instanceof Set) || a.size !== b.size) return false;
      var valuesB = Array.from(b.values());
      var setOk = true;
      a.forEach(function (value) {
        if (!setOk || b.has(value)) return;
        if (typeof value !== 'object' || value === null) { setOk = !strict && valuesB.some(function (other) { return value == other; }); return; }
        setOk = valuesB.some(function (other) { return deepEqual(value, other, strict, memo); });
      });
      if (!setOk) return false;
    }
    var keysA = ownKeys(a, strict);
    var keysB = ownKeys(b, strict);
    if (keysA.length !== keysB.length) return false;
    for (var k = 0; k < keysA.length; k++) {
      var key = keysA[k];
      if (!Object.prototype.propertyIsEnumerable.call(b, key)) return false;
      if (!deepEqual(a[key], b[key], strict, memo)) return false;
    }
    return true;
  }
  function ownKeys(value, strict) {
    var keys = Object.keys(value);
    if (ArrayBuffer.isView(value)) keys = keys.filter(function (k) { return !/^(0|[1-9][0-9]*)$/.test(k); });
    if (strict) keys = keys.concat(Object.getOwnPropertySymbols(value).filter(function (s) { return Object.prototype.propertyIsEnumerable.call(value, s); }));
    return keys;
  }
  sandbox.isDeepEqual = function (a, b, strict) { return deepEqual(a, b, strict, []); };

  // --- matching what was thrown --------------------------------------------------------

  function matches(error, expected, strict) {
    if (expected === undefined) return true;
    if (typeof expected === 'function') {
      if (expected.prototype !== undefined && error instanceof expected) return true;
      if (Error.isPrototypeOf(expected) || expected === Error) return false;
      return expected.call({}, error) === true;
    }
    // As in Node, against the error as a string: "TypeError: message" for an Error.
    if (expected instanceof RegExp) return expected.test(String(error));
    if (typeof expected === 'object' && expected !== null) {
      var keys = Object.keys(expected);
      // As in Node, an Error given as expected is matched on its name and message too, which are not enumerable.
      if (expected instanceof Error) keys = keys.concat(['name', 'message'].filter(function (key) { return keys.indexOf(key) < 0; }));
      for (var i = 0; i < keys.length; i++) {
        var want = expected[keys[i]];
        var got = error === null || error === undefined ? undefined : error[keys[i]];
        if (want instanceof RegExp && typeof got === 'string' ? !want.test(got) : !deepEqual(got, want, strict, [])) return false;
      }
      return true;
    }
    return false;
  }

  function make(strict) {
    function fail(message, generated, actual, expected, operator) {
      if (message instanceof Error) throw message;
      throw AssertionError({ message: message === undefined ? generated : message, generated: message === undefined, actual: actual, expected: expected, operator: operator });
    }
    var assert = function ok(value, message) {
      if (arguments.length === 0) fail(undefined, 'No value argument passed to \u0060assert.ok()\u0060', undefined, true, '==');
      if (!value) fail(message, 'The expression evaluated to a falsy value:\n\n  assert.ok(' + show(value) + ')\n', value, true, '==');
    };
    assert.ok = assert;
    var same = strict ? Object.is : function (a, b) { return a == b || (a !== a && b !== b); };
    assert.strictEqual = function (a, b, message) { if (!Object.is(a, b)) fail(message, 'Expected values to be strictly equal:\n\n' + show(a) + ' !== ' + show(b) + '\n', a, b, 'strictEqual'); };
    assert.notStrictEqual = function (a, b, message) { if (Object.is(a, b)) fail(message, 'Expected "actual" to be strictly unequal to: ' + show(b), a, b, 'notStrictEqual'); };
    assert.deepStrictEqual = function (a, b, message) { if (!deepEqual(a, b, true, [])) fail(message, 'Expected values to be strictly deep-equal:\n' + show(a) + '\n\nshould equal\n\n' + show(b), a, b, 'deepStrictEqual'); };
    assert.notDeepStrictEqual = function (a, b, message) { if (deepEqual(a, b, true, [])) fail(message, 'Expected "actual" not to be strictly deep-equal to: ' + show(b), a, b, 'notDeepStrictEqual'); };
    if (strict) {
      assert.equal = assert.strictEqual;
      assert.notEqual = assert.notStrictEqual;
      assert.deepEqual = assert.deepStrictEqual;
      assert.notDeepEqual = assert.notDeepStrictEqual;
    } else {
      assert.equal = function (a, b, message) { if (!same(a, b)) fail(message, show(a) + ' == ' + show(b), a, b, '=='); };
      assert.notEqual = function (a, b, message) { if (same(a, b)) fail(message, show(a) + ' != ' + show(b), a, b, '!='); };
      assert.deepEqual = function (a, b, message) { if (!deepEqual(a, b, false, [])) fail(message, 'Expected values to be loosely deep-equal:\n\n' + show(a) + '\n\nshould loosely deep-equal\n\n' + show(b), a, b, 'deepEqual'); };
      assert.notDeepEqual = function (a, b, message) { if (deepEqual(a, b, false, [])) fail(message, '"actual" deepEqual "expected"', a, b, 'notDeepEqual'); };
    }
    assert.match = function (text, pattern, message) { if (typeof text !== 'string' || !pattern.test(text)) fail(message, 'The input did not match the regular expression ' + String(pattern) + '. Input:\n\n' + show(text) + '\n', text, pattern, 'match'); };
    assert.doesNotMatch = function (text, pattern, message) { if (typeof text !== 'string' || pattern.test(text)) fail(message, 'The input was expected to not match the regular expression ' + String(pattern) + '. Input:\n\n' + show(text) + '\n', text, pattern, 'doesNotMatch'); };
    assert.fail = function (message) {
      if (arguments.length >= 2) return fail(arguments[2], show(arguments[0]) + ' ' + (arguments[3] || '!=') + ' ' + show(arguments[1]), arguments[0], arguments[1], arguments[3] || '!=');
      fail(message, 'Failed', undefined, undefined, 'fail');
    };
    assert.ifError = function (value) {
      if (value === null || value === undefined) return;
      var error = AssertionError({ message: 'ifError got unwanted exception: ' + (value && value.message !== undefined ? value.message : show(value)), actual: value, expected: null, operator: 'ifError', generated: false });
      throw error;
    };
    assert.throws = function (run, expected, message) {
      if (typeof expected === 'string') { message = expected; expected = undefined; }
      try { run(); } catch (error) {
        if (!matches(error, expected, strict)) {
          if (typeof expected === 'function' && (Error.isPrototypeOf(expected) || expected === Error)) {
            fail(message, 'The error is expected to be an instance of "' + expected.name + '". Received "' + (error && error.constructor ? error.constructor.name : typeof error) + '"\n\nError message:\n\n' + (error && error.message), error, expected, 'throws');
          }
          fail(message, 'The error thrown does not match: ' + show(error && error.message !== undefined ? error.message : error), error, expected, 'throws');
        }
        return;
      }
      fail(message, 'Missing expected exception' + (expected && expected.name ? ' (' + expected.name + ').' : '.'), undefined, expected, 'throws');
    };
    assert.doesNotThrow = function (run, expected, message) {
      if (typeof expected === 'string') { message = expected; expected = undefined; }
      try { run(); } catch (error) { fail(message, 'Got unwanted exception.\nActual message: ' + show(error && error.message !== undefined ? error.message : error), error, expected, 'doesNotThrow'); }
    };
    assert.rejects = async function (promise, expected, message) {
      if (typeof expected === 'string') { message = expected; expected = undefined; }
      // A function that throws before it returns a promise has not rejected: what it threw is passed on, as in Node.
      var pending = typeof promise === 'function' ? promise() : promise;
      try { await pending; } catch (error) {
        if (!matches(error, expected, strict)) fail(message, 'The rejection does not match: ' + show(error && error.message !== undefined ? error.message : error), error, expected, 'rejects');
        return;
      }
      fail(message, 'Missing expected rejection' + (expected && expected.name ? ' (' + expected.name + ').' : '.'), undefined, expected, 'rejects');
    };
    assert.doesNotReject = async function (promise, expected, message) {
      if (typeof expected === 'string') { message = expected; expected = undefined; }
      var pending = typeof promise === 'function' ? promise() : promise;
      try { await pending; } catch (error) { fail(message, 'Got unwanted rejection.\nActual message: ' + show(error && error.message !== undefined ? error.message : error), error, expected, 'doesNotReject'); }
    };
    assert.partialDeepStrictEqual = sandbox.unavailable('assert.partialDeepStrictEqual', 'the sandbox\'s node:assert has the functions of Node 22');
    assert.CallTracker = sandbox.unavailable('assert.CallTracker', 'it is deprecated in Node, and the sandbox does not have it');
    assert.AssertionError = AssertionError;
    return assert;
  }

  var legacy = make(false);
  var strict = make(true);
  legacy.strict = strict;
  strict.strict = strict;
  sandbox.assertStrict = strict;
  return legacy;
}`;
